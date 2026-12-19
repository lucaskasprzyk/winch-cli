import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readBlock } from "../src/block.ts";
import { run } from "../src/main.ts";
import type { ExecutionRecord } from "../src/record.ts";
import { ACTIONS, type StationAction } from "../src/run.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { openItem } from "../src/step.ts";
import { STEPS, type StepDefinition } from "../src/steps.ts";
import { stopRun } from "../src/stop.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RunAgent,
  runAgent,
  type Seen,
  STAND_IN_ACTIONS,
  STAND_IN_STEPS,
  STEPS_BEFORE_REVIEW,
  type Turn,
} from "./helpers/run-agent.ts";
import { MAIN_SETUP as SETUP } from "./helpers/setups.ts";

// A phase changes code, so it starts only with checks to run (#41).
const MAIN_SETUP = `${SETUP}checks: ["true"]\n`;

import {
  BRANCH,
  envWith,
  type FaultyTracker,
  ITEM_DIR,
  onOrigin,
  seedBranch,
  takenRequirements,
  trackerWith,
} from "./helpers/step-run.ts";

const scratch = mkdtempSync(join(tmpdir(), "winch-run-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
});

const RECORD = `${ITEM_DIR}/execution-record.json`;

interface World {
  r: Repos;
  tracker: FaultyTracker;
  host: MemoryHost;
}

/** A world whose setup has these `limits`, or none with null. */
function world(
  limits: string | null = "{ rounds: 3, fix-attempts: 2 }",
): World {
  const r = makeRepos({
    [SETUP_PATH]:
      limits === null ? MAIN_SETUP : `${MAIN_SETUP}limits: ${limits}\n`,
  });
  repos.push(r);
  return { r, tracker: trackerWith(), host: new MemoryHost() };
}

interface RunOptions {
  /** What follows `winch run 1` on the command line. */
  args?: string[];
  work?: string;
  steps?: Record<string, StepDefinition>;
  actions?: Record<string, StationAction>;
}

/** `winch run 1` in process, with the world's tracker and host kept across the run's reads. */
async function runIn(w: World, agent: RunAgent, options: RunOptions = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(
    ["run", "1", ...(options.args ?? [])],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    {
      cwd: options.work ?? w.r.work,
      env: envWith(agent.bin),
      tracker: () => w.tracker,
      host: () => w.host,
      steps: options.steps ?? STAND_IN_STEPS,
      actions: options.actions ?? STAND_IN_ACTIONS,
    },
  );
  return { code, stdout, stderr };
}

function agentWith(turns: Record<string, Turn[]>): RunAgent {
  return runAgent(scratch, turns);
}

/** The starts as `step`, `step round N` or `step phase N`, for comparing in one line. */
function starts(seen: Seen[]): string[] {
  return seen.map(({ step, round, phase }) =>
    phase !== null
      ? `${step} phase ${phase}`
      : round !== null
        ? `${step} round ${round}`
        : step,
  );
}

function recordOnOrigin(w: World): ExecutionRecord {
  return JSON.parse(onOrigin(w.r, RECORD));
}

function originTip(w: World): string {
  return git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

/** The bodies of the event comments of stops on the item. */
function stopComments(w: World, heading = "Run stopped"): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => String(comment.body))
    .filter((body) => body.startsWith(`### ${heading}`));
}

async function needsHuman(w: World): Promise<boolean> {
  return (await w.tracker.read("1")).signals.includes("needs-human");
}

/** Changes the setup on origin's default branch, as a person merging there would. */
function changeLimits(w: World, limits: string): void {
  const dir = mkdtempSync(join(w.r.root, "main-"));
  git(w.r.root, "clone", "--quiet", w.r.origin, dir);
  writeFile(join(dir, SETUP_PATH), `${MAIN_SETUP}limits: ${limits}\n`);
  git(dir, "commit", "--quiet", "-am", "Change the limits");
  git(dir, "push", "--quiet", "origin", "HEAD:main");
}

/** Commits a file on the item branch on origin, as a person answering on the branch would. */
function commitOnBranch(w: World, path: string, content: string): void {
  const dir = mkdtempSync(join(w.r.root, "person-"));
  git(w.r.root, "clone", "--quiet", "--branch", BRANCH, w.r.origin, dir);
  writeFile(join(dir, path), content);
  git(dir, "commit", "--quiet", "-am", "Answer on the branch");
  git(dir, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
}

function subjectOnOrigin(w: World): string {
  return git(w.r.origin, "log", "-1", "--format=%s", `refs/heads/${BRANCH}`);
}

const WHOLE_RUN: Record<string, Turn[]> = {
  plan: [{ phases: 2 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
  review: [{ verdict: "approve" }],
};

describe("winch run: the graph (#37)", () => {
  it("goes take → plan → plan-review → phases → review approve with stand-ins, and exits 0", async () => {
    const w = world();
    const agent = agentWith(WHOLE_RUN);
    const result = await runIn(w, agent);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "phase phase 1",
      "phase phase 2",
      "review round 1",
    ]);
    assert.match(
      result.stdout,
      /^Run: take for item 1$[\s\S]*^Run: plan-review \(round 1\) for item 1$[\s\S]*^Run: phase 1 for item 1$[\s\S]*^Run: item 1 is done: the review of round 1 approved$/m,
    );
    const record = recordOnOrigin(w);
    assert.deepEqual(record.rounds, {
      planReview: [{ round: 1, fixAttempts: 0 }],
      codeReview: [{ round: 1, fixAttempts: 0 }],
    });
    assert.equal(record.admission?.round, 1);
    assert.doesNotMatch(result.stdout, /^Run: admission/m);
    assert.deepEqual(
      record.phases.map(({ phase, fixAttempts }) => ({ phase, fixAttempts })),
      [
        { phase: 1, fixAttempts: 0 },
        { phase: 2, fixAttempts: 0 },
      ],
    );
    for (const entry of record.phases) {
      // The commit that finished the phase holds its artifact.
      assert.match(
        git(
          w.r.origin,
          "show",
          `${entry.commit}:${ITEM_DIR}/phases/${entry.phase}.md`,
        ),
        new RegExp(`^phase: ${entry.phase}$`, "m"),
      );
    }
    assert.equal(record.stopped, null);
    assert.equal(stopComments(w).length, 0);
    assert.equal(await needsHuman(w), false);
  });

  it("ends with exit 1 and a sentence naming the step when it reaches a step this winch does not have, and stops nothing", async () => {
    const w = world();
    const agent = agentWith(WHOLE_RUN);
    // A winch without the step review: the released program's actions (the take) and its steps
    // but review, so the run ends at the first step that table does not have.
    const result = await runIn(w, agent, {
      steps: STEPS_BEFORE_REVIEW,
      actions: ACTIONS,
    });
    assert.equal(result.code, 1);
    assert.match(
      result.stdout,
      /^Run: take for item 1$[\s\S]*^Run: plan for item 1$[\s\S]*^Run: plan-review \(round 1\) for item 1$[\s\S]*^Run: phase 2 for item 1$/m,
    );
    assert.match(
      result.stderr,
      /^winch run: the run of item 1 reached review \(round 1\), and this winch does not have the step review yet$/m,
    );
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "phase phase 1",
      "phase phase 2",
    ]);
    assert.equal(recordOnOrigin(w).stopped, null);
    assert.equal(stopComments(w).length, 0);
    assert.equal(await needsHuman(w), false);
    // Without the take, a run ends at the first station.
    const fresh = world();
    const none = await runIn(fresh, agent, { steps: {}, actions: {} });
    assert.equal(none.code, 1);
    assert.equal(
      none.stderr,
      "winch run: the run of item 1 reached take, and this winch does not have its action take yet\n",
    );
  });
});

describe("winch run: the resume from the last commit (#37)", () => {
  it("begins with the step after the last pushed one, also from another clone", async () => {
    const w = world();
    const first = agentWith(WHOLE_RUN);
    const { "plan-review": _, ...withoutReview } = STAND_IN_STEPS;
    assert.equal((await runIn(w, first, { steps: withoutReview })).code, 1);
    assert.deepEqual(starts(first.seen()), ["plan"]);

    const other = mkdtempSync(join(w.r.root, "other-clone-"));
    git(w.r.root, "clone", "--quiet", w.r.origin, other);
    const second = agentWith(WHOLE_RUN);
    const result = await runIn(w, second, { work: other });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(second.seen()), [
      "plan-review round 1",
      "phase phase 1",
      "phase phase 2",
      "review round 1",
    ]);
  });

  it("repeats an interrupted step in the same round", async () => {
    const w = world();
    const first = agentWith({ ...WHOLE_RUN, "plan-review": [{ hang: true }] });
    const pending = runIn(w, first);
    for (let tries = 0; tries < 400; tries += 1) {
      if (first.seen().some((seen) => seen.step === "plan-review")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    process.kill(process.pid, "SIGINT");
    const interrupted = await pending;
    assert.equal(interrupted.code, 130);
    const tip = originTip(w);

    const second = agentWith(WHOLE_RUN);
    const result = await runIn(w, second);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(second.seen()).slice(0, 1), [
      "plan-review round 1",
    ]);
    assert.notEqual(originTip(w), tip);
    assert.deepEqual(recordOnOrigin(w).rounds.planReview, [
      { round: 1, fixAttempts: 0 },
    ]);
  });
});

describe("winch run: the stop (#37)", () => {
  it("posts one event comment, sets needs-human, pushes a record with stopped, and exits 1", async () => {
    const w = world();
    const agent = agentWith({ ...WHOLE_RUN, plan: [{ exit: 1 }] });
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /^winch run: stopped at plan for item 1: plan failed \(agent-exit\): the agent exited with 1$/m,
    );
    const comments = stopComments(w);
    assert.equal(comments.length, 1);
    for (const heading of [
      "What was done",
      "What failed",
      "Who it goes to",
      "How to resume",
    ]) {
      assert.match(comments[0] ?? "", new RegExp(`^#### ${heading}$`, "m"));
    }
    assert.equal(await needsHuman(w), true);
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "agent-exit",
      step: "plan",
      round: null,
    });
    // The stop committed on top of the failed attempt's own record, and pushed.
    assert.equal(git(w.r.work, "rev-parse", "HEAD"), originTip(w));
  });

  it("still sets needs-human and pushes when the comment cannot be posted, and says so", async () => {
    const w = world();
    w.tracker.fail("event");
    const agent = agentWith({ ...WHOLE_RUN, plan: [{ exit: 1 }] });
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /^winch run: the stop was not posted on item 1: event failed on purpose; the next run that stops posts it$/m,
    );
    assert.equal(stopComments(w).length, 0);
    assert.equal(await needsHuman(w), true);
    assert.equal(recordOnOrigin(w).stopped?.reason, "agent-exit");
  });

  it("turns the budget refusal inside a run into the stop, at the step and round it refused", async () => {
    // Each attempt reports $0.0123: the plan uses up a budget of $0.01.
    const w = world("{ rounds: 3, fix-attempts: 2, budget-usd: 0.01 }");
    const agent = agentWith(WHOLE_RUN);
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()), ["plan"]);
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "budget",
      step: "plan-review",
      round: 1,
    });
    assert.equal(stopComments(w).length, 1);
    assert.equal(await needsHuman(w), true);
  });

  it("gives an attempt again for a cause the step lists, as many as limits.fix-attempts allows, then stops", async () => {
    const w = world("{ rounds: 3, fix-attempts: 1 }");
    const steps = {
      ...STAND_IN_STEPS,
      plan: {
        ...(STAND_IN_STEPS.plan as StepDefinition),
        retry: ["agent-exit"],
      },
    };
    const agent = agentWith({ ...WHOLE_RUN, plan: [{ exit: 1 }] });
    const result = await runIn(w, agent, { steps });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()), ["plan", "plan"]);
    assert.match(
      result.stderr,
      /^winch run: agent-exit is the agent's to repair: plan is attempted again \(1 of 1\)$/m,
    );
    assert.match(
      result.stderr,
      /^winch run: stopped at plan for item 1: plan failed after 1 more attempt \(agent-exit\)/m,
    );
    // A cause the step does not list stops at once.
    const other = world("{ rounds: 3, fix-attempts: 1 }");
    const silent = agentWith({ ...WHOLE_RUN, plan: [{ exit: 0 }] });
    const once = await runIn(other, silent, { steps });
    assert.equal(once.code, 1);
    assert.deepEqual(starts(silent.seen()), ["plan"]);
    assert.equal(recordOnOrigin(other).stopped?.reason, "no-artifact");
  });
});

describe("winch run: rounds (#37)", () => {
  const CODE_REVIEW: Record<string, Turn[]> = {
    plan: [{ phases: 1 }],
    "plan-review": [{ verdict: "request-changes" }, { verdict: "approve" }],
    phase: [{}],
    review: [{ verdict: "request-changes" }],
    fix: [{}],
  };

  it("with rounds: 3 gives three code review rounds after a plan review of two, and the third request-changes stops", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2 }");
    const agent = agentWith(CODE_REVIEW);
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "plan round 1",
      "plan-review round 2",
      "phase phase 1",
      "review round 1",
      "fix round 1",
      "review round 2",
      "fix round 2",
      "review round 3",
    ]);
    const record = recordOnOrigin(w);
    assert.equal(record.rounds.planReview.length, 2);
    assert.equal(record.rounds.codeReview.length, 3);
    assert.deepEqual(record.stopped, {
      reason: "rounds",
      step: "fix",
      round: 3,
    });
    assert.equal(stopComments(w).length, 1);
    assert.equal(await needsHuman(w), true);
  });

  it("stops the plan review loop on its own third request-changes, before any phase", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2 }");
    const agent = agentWith({
      ...CODE_REVIEW,
      "plan-review": [{ verdict: "request-changes" }],
    });
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "plan round 1",
      "plan-review round 2",
      "plan round 2",
      "plan-review round 3",
    ]);
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "rounds",
      step: "plan",
      round: 3,
    });
  });
});

describe("winch run: a later run of a stopped item (#37)", () => {
  it("stops again while the round limit still holds, and goes on once it is raised, clearing stopped and needs-human", async () => {
    const w = world("{ rounds: 1, fix-attempts: 2 }");
    const first = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ verdict: "request-changes" }],
      fix: [{}],
    });
    assert.equal((await runIn(w, first)).code, 1);
    const stoppedAt = originTip(w);
    const stopped = recordOnOrigin(w).stopped;
    assert.deepEqual(stopped, { reason: "rounds", step: "fix", round: 1 });

    const again = agentWith({ fix: [{}], review: [{ verdict: "approve" }] });
    const held = await runIn(w, again);
    assert.equal(held.code, 1);
    assert.deepEqual(again.seen(), []);
    assert.equal(originTip(w), stoppedAt);
    assert.deepEqual(recordOnOrigin(w).stopped, stopped);
    assert.equal(stopComments(w).length, 2);
    assert.equal(await needsHuman(w), true);

    changeLimits(w, "{ rounds: 2, fix-attempts: 2 }");
    const goes = await runIn(w, again);
    assert.equal(goes.code, 0, goes.stderr);
    assert.deepEqual(starts(again.seen()), ["fix round 1", "review round 2"]);
    // The first commit after the stop is the fix's, and its record has the stop cleared.
    const next = git(
      w.r.origin,
      "rev-list",
      "--reverse",
      `${stoppedAt}..refs/heads/${BRANCH}`,
    ).split("\n")[0];
    const nextRecord = JSON.parse(
      git(w.r.origin, "show", `${next}:${RECORD}`),
    ) as ExecutionRecord;
    assert.equal(nextRecord.stopped, null);
    assert.match(
      git(w.r.origin, "show", `${next}:${ITEM_DIR}/review.md`),
      /^Decision: answered$/m,
    );
    assert.equal(recordOnOrigin(w).stopped, null);
    assert.equal(await needsHuman(w), false);
    assert.equal(stopComments(w).length, 2);
  });

  it("stops again while the budget is used up, and goes on once it is raised", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2, budget-usd: 0.01 }");
    const first = agentWith(WHOLE_RUN);
    assert.equal((await runIn(w, first)).code, 1);
    const stoppedAt = originTip(w);

    const again = agentWith(WHOLE_RUN);
    assert.equal((await runIn(w, again)).code, 1);
    assert.deepEqual(again.seen(), []);
    assert.equal(originTip(w), stoppedAt);
    assert.equal(recordOnOrigin(w).stopped?.reason, "budget");
    assert.equal(stopComments(w).length, 2);

    changeLimits(w, "{ rounds: 3, fix-attempts: 2, budget-usd: 10 }");
    const goes = await runIn(w, again);
    assert.equal(goes.code, 0, goes.stderr);
    assert.deepEqual(starts(again.seen())[0], "plan-review round 1");
    assert.equal(recordOnOrigin(w).stopped, null);
    assert.equal(await needsHuman(w), false);
  });
});

describe("winch run: what the working tree holds is not proof (#37)", () => {
  it("does the review again when the working tree holds an approving review.md no commit holds", async () => {
    const w = world();
    const first = agentWith({ ...WHOLE_RUN, review: [{ hang: true }] });
    const pending = runIn(w, first);
    for (let tries = 0; tries < 800; tries += 1) {
      if (first.seen().some((seen) => seen.step === "review")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    process.kill(process.pid, "SIGINT");
    assert.equal((await pending).code, 130);
    // What #45 leaves after an approve: review.md in the working tree, committed nowhere.
    writeFile(
      join(w.r.work, ITEM_DIR, "review.md"),
      "verdict: approve\nround: 1\n",
    );
    const second = agentWith(WHOLE_RUN);
    const result = await runIn(w, second);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(second.seen()), ["review round 1"]);
  });
});

describe("winch run: faults of a step (#37)", () => {
  it("ends with exit 1 when a step completed but what it committed does not make its station done", async () => {
    const w = world();
    const steps = {
      ...STAND_IN_STEPS,
      review: {
        skill: "winch-plan",
        artifact: "review.md",
        scope: "item" as const,
      },
    };
    const agent = agentWith(WHOLE_RUN);
    const result = await runIn(w, agent, { steps });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /^winch run: review \(round 1\) of item 1 completed, but what it committed does not make it done/m,
    );
    assert.equal(
      starts(agent.seen()).filter((seen) => seen.startsWith("review")).length,
      1,
    );
  });
});

describe("winch run: the stop for a question (#37)", () => {
  it("posts the question, commits what the step left with the record, and names who it goes to", async () => {
    const w = world();
    // A stop comes after the take, on the item branch.
    seedBranch(w.r, { [`${ITEM_DIR}/requirements.md`]: takenRequirements() });
    const io = { stdout: () => {}, stderr: () => {} };
    const session = await openItem(
      "1",
      {
        cwd: w.r.work,
        env: envWith(agentWith({}).bin),
        tracker: () => w.tracker,
        host: () => w.host,
      },
      io,
    );
    const plan = "# Plan\n\n## Open questions\n\n- Which greeting?\n";
    const code = await stopRun(
      session,
      {
        kind: "question",
        reason: "open-question",
        step: "plan",
        round: null,
        what: "The plan has an open question: Which greeting?",
        resume: "Answer the question in plan.md on the item branch.",
        files: [{ path: `${ITEM_DIR}/plan.md`, content: plan }],
      },
      [],
      io,
    );
    assert.equal(code, 1);
    assert.equal(onOrigin(w.r, `${ITEM_DIR}/plan.md`), plan.trimEnd());
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "open-question",
      step: "plan",
      round: null,
    });
    const questions = stopComments(w, "Question");
    assert.equal(questions.length, 1);
    assert.match(
      questions[0] ?? "",
      /Whoever can answer the question for this item/,
    );
    assert.equal(stopComments(w).length, 0);
    assert.equal(await needsHuman(w), true);
  });
});

describe("winch run: the command line (#37)", () => {
  it("takes exactly one item reference, and its usage names the command", async () => {
    for (const args of [["run"], ["run", "1", "2"], ["run", "-x"]]) {
      let stderr = "";
      const code = await run(
        args,
        {
          stdout: () => {},
          stderr: (text) => {
            stderr += text;
          },
        },
        { cwd: scratch, env: {} },
      );
      assert.equal(code, 2, args.join(" "));
      assert.match(stderr, /^ {7}winch run <item-ref>$/m);
    }
  });
});

describe("winch run --until (#76)", () => {
  function branchOnOrigin(w: World): boolean {
    return (
      git(w.r.origin, "for-each-ref", `refs/heads/${BRANCH}`).trim() !== ""
    );
  }

  it("ends before the station it names with exit 4, starts nothing of it, and the next run goes on from there", async () => {
    const w = world();
    const agent = agentWith(WHOLE_RUN);
    const first = await runIn(w, agent, { args: ["--until", "phase"] });
    assert.equal(first.code, 4, first.stderr);
    assert.deepEqual(starts(agent.seen()), ["plan", "plan-review round 1"]);
    assert.match(
      first.stdout,
      /^Run: item 1 ends before phase 1, as --until phase asks$/m,
    );
    assert.doesNotMatch(first.stdout, /^Run: phase 1 for item 1$/m);
    const admitted = originTip(w);
    assert.deepEqual(recordOnOrigin(w).phases, []);
    assert.equal(recordOnOrigin(w).stopped, null);
    assert.equal(stopComments(w).length, 0);
    assert.equal(await needsHuman(w), false);

    // Started again with the same option, it ends there again and commits nothing.
    const again = await runIn(w, agent, { args: ["--until", "phase"] });
    assert.equal(again.code, 4, again.stderr);
    assert.equal(agent.seen().length, 2);
    assert.equal(originTip(w), admitted);

    const second = await runIn(w, agent, { args: ["--until", "review"] });
    assert.equal(second.code, 4, second.stderr);
    assert.deepEqual(starts(agent.seen()).slice(2), [
      "phase phase 1",
      "phase phase 2",
    ]);
    assert.match(
      second.stdout,
      /^Run: pull-request for item 1$[\s\S]*^Run: item 1 ends before review \(round 1\), as --until review asks$/m,
    );
    assert.deepEqual(recordOnOrigin(w).rounds.codeReview, []);

    const last = await runIn(w, agent);
    assert.equal(last.code, 0, last.stderr);
    assert.deepEqual(starts(agent.seen()).slice(4), ["review round 1"]);
    assert.match(
      last.stdout,
      /^Run: item 1 is done: the review of round 1 approved$/m,
    );
  });

  it("ends before the take with exit 4 and leaves the item untaken", async () => {
    const w = world();
    const agent = agentWith(WHOLE_RUN);
    const result = await runIn(w, agent, { args: ["--until", "take"] });
    assert.equal(result.code, 4, result.stderr);
    assert.match(
      result.stdout,
      /^Run: item 1 ends before take, as --until take asks$/m,
    );
    assert.equal(branchOnOrigin(w), false);
    assert.deepEqual(agent.seen(), []);
  });

  it("refuses a name that is no station, and a malformed option, with exit 2 and nothing written", async () => {
    const w = world();
    const agent = agentWith(WHOLE_RUN);
    const named = await runIn(w, agent, { args: ["--until", "merge"] });
    assert.equal(named.code, 2);
    assert.equal(
      named.stderr,
      "winch run: --until names merge, which is no station; the stations are take, plan, plan-review, phase, pull-request, review, fix\n",
    );
    for (const args of [
      ["--until"],
      ["--until", ""],
      ["--until", "-review"],
      ["--until", "review", "--until", "fix"],
      ["--until", "review", "--fix-comment"],
      ["--fix-comment", "7", "--fix-comment", "8"],
      ["--after", "review"],
    ]) {
      const result = await runIn(w, agent, { args });
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.stderr, /^Usage: winch/, args.join(" "));
    }
    assert.equal(branchOnOrigin(w), false);
    assert.deepEqual(agent.seen(), []);
  });

  it("takes --until and --fix-comment together, in either order", async () => {
    const w = world();
    const agent = agentWith(WHOLE_RUN);
    for (const args of [
      ["--until", "review", "--fix-comment", "7"],
      ["--fix-comment", "7", "--until", "review"],
    ]) {
      const result = await runIn(w, agent, { args });
      // The order is read first: an item without a pull request has nothing to order.
      assert.equal(result.code, 1, args.join(" "));
      assert.equal(
        result.stderr,
        "winch run: item 1 has no pull request in its record, so comment 7 orders nothing\n",
      );
    }
    assert.deepEqual(agent.seen(), []);
  });
});

describe("winch run: the end of a run (#37, round 1)", () => {
  it("ends with exit 0 on an approve the review leaves uncommitted, and a later run reviews again in the same round", async () => {
    const w = world();
    const review = STAND_IN_STEPS.review as StepDefinition;
    const steps = {
      ...STAND_IN_STEPS,
      review: {
        ...review,
        uncommitted: (facts: { verdict?: string }) =>
          facts.verdict === "approve",
      },
    };
    const first = agentWith(WHOLE_RUN);
    const result = await runIn(w, first, { steps });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /^Run: item 1 is done: the review of round 1 approved$/m,
    );
    // Nothing committed after the approve: the last commit is the one before the review, the
    // identifiers of the comments the action pull-request wrote (#44).
    assert.equal(subjectOnOrigin(w), "Record the comments of item 1");
    assert.equal(
      git(
        w.r.origin,
        "ls-tree",
        `refs/heads/${BRANCH}`,
        `${ITEM_DIR}/review.md`,
      ),
      "",
    );

    const second = agentWith({ review: [{ verdict: "approve" }] });
    const again = await runIn(w, second, { steps });
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual(starts(second.seen()), ["review round 1"]);
  });
});

describe("winch run: the loop limits (#37, round 1)", () => {
  for (const [limits, missing] of [
    ["{ rounds: 3 }", "limits.fix-attempts"],
    ["{ fix-attempts: 2 }", "limits.rounds"],
    [null, "limits.rounds"],
  ] as const) {
    it(`does not start with ${limits ?? "no limits"}, and names ${missing}`, async () => {
      const w = world(limits);
      const agent = agentWith(WHOLE_RUN);
      const result = await runIn(w, agent);
      assert.equal(result.code, 1);
      assert.equal(
        result.stderr,
        `winch run: item 1 is not run: .winch/setup.yaml on the default branch sets no ${missing}, and without it a loop of the run has no end; set it there\n`,
      );
      assert.deepEqual(agent.seen(), []);
      assert.equal(w.tracker.comments("1").length, 0);
      assert.equal(await needsHuman(w), false);
    });
  }
});

describe("winch run: the plan station with the completeness check (#37, round 1)", () => {
  it("stops for an open question with the plan committed, stops again without an attempt, and goes on once the branch's plan holds none", async () => {
    const w = world();
    const first = agentWith({
      ...WHOLE_RUN,
      plan: [{ phases: 1, questions: ["Which greeting?"] }],
    });
    const result = await runIn(w, first);
    assert.equal(result.code, 1);
    assert.deepEqual(starts(first.seen()), ["plan"]);
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "open-question",
      step: "plan",
      round: null,
    });
    const plan = onOrigin(w.r, `${ITEM_DIR}/plan.md`);
    assert.match(plan, /^- Which greeting\?$/m);
    assert.match(plan, /^## Vision$/m);
    const questions = stopComments(w, "Question");
    assert.equal(questions.length, 1);
    assert.match(questions[0] ?? "", /Which greeting\?/);
    assert.equal(await needsHuman(w), true);
    const stoppedAt = originTip(w);

    const again = agentWith(WHOLE_RUN);
    const held = await runIn(w, again);
    assert.equal(held.code, 1);
    assert.deepEqual(again.seen(), []);
    assert.equal(originTip(w), stoppedAt);
    assert.equal(stopComments(w, "Question").length, 2);

    commitOnBranch(
      w,
      `${ITEM_DIR}/plan.md`,
      `${plan.replace("- Which greeting?", "none")}\n`,
    );
    const goes = await runIn(w, again);
    assert.equal(goes.code, 0, goes.stderr);
    assert.equal(starts(again.seen())[0], "plan-review round 1");
    assert.equal(recordOnOrigin(w).stopped, null);
    assert.equal(await needsHuman(w), false);
  });

  it("attempts an incomplete plan again with completeness.txt, as many times as limits.fix-attempts allows, then stops", async () => {
    const w = world("{ rounds: 3, fix-attempts: 1 }");
    const agent = agentWith({ ...WHOLE_RUN, plan: [{ incomplete: true }] });
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(
      agent.seen().map(({ step, completeness }) => [step, completeness]),
      [
        ["plan", false],
        ["plan", true],
      ],
    );
    assert.match(
      result.stderr,
      /^winch run: incomplete-plan is the agent's to repair: plan is attempted again \(1 of 1\)$/m,
    );
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "incomplete-plan",
      step: "plan",
      round: null,
    });

    const other = world("{ rounds: 3, fix-attempts: 1 }");
    const repaired = agentWith({
      ...WHOLE_RUN,
      plan: [{ incomplete: true }, { phases: 1 }],
    });
    const goes = await runIn(other, repaired);
    assert.equal(goes.code, 0, goes.stderr);
    assert.deepEqual(starts(repaired.seen()).slice(0, 3), [
      "plan",
      "plan",
      "plan-review round 1",
    ]);
  });

  for (const phases of [0, 1.5]) {
    it(`fails with a sentence, and stops nothing, when the plan gives ${phases} phases`, async () => {
      const w = world();
      const plan = STEPS.plan as StepDefinition;
      const read = plan.read as NonNullable<StepDefinition["read"]>;
      const steps = {
        ...STAND_IN_STEPS,
        plan: {
          ...plan,
          read: (content: Buffer, requirements: Buffer | null) => ({
            ...read(content, requirements),
            phases,
          }),
        },
      };
      const agent = agentWith(WHOLE_RUN);
      const result = await runIn(w, agent, { steps });
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        new RegExp(
          `^winch run: the run of item 1 cannot go on: the plan gives ${phases} as its number of phases, and a run needs a whole number of at least 1$`,
          "m",
        ),
      );
      assert.ok(!starts(agent.seen()).some((s) => s.startsWith("phase")));
      assert.equal(stopComments(w).length, 0);
      assert.equal(await needsHuman(w), false);
    });
  }
});

describe("winch run: when a stop is cleared (#37, round 1)", () => {
  it("keeps stopped and needs-human through a failed attempt that is made again, until an attempt completes", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2, budget-usd: 0.01 }");
    assert.equal((await runIn(w, agentWith(WHOLE_RUN))).code, 1);
    assert.equal(recordOnOrigin(w).stopped?.reason, "budget");
    changeLimits(w, "{ rounds: 3, fix-attempts: 2, budget-usd: 10 }");

    const steps = {
      ...STAND_IN_STEPS,
      "plan-review": {
        ...(STAND_IN_STEPS["plan-review"] as StepDefinition),
        retry: ["agent-exit"],
      },
    };
    const agent = agentWith({
      ...WHOLE_RUN,
      "plan-review": [{ exit: 1 }, { hang: true }],
    });
    const pending = runIn(w, agent, { steps });
    for (let tries = 0; tries < 800; tries += 1) {
      if (agent.seen().length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    process.kill(process.pid, "SIGINT");
    assert.equal((await pending).code, 130);
    assert.deepEqual(starts(agent.seen()), [
      "plan-review round 1",
      "plan-review round 1",
    ]);
    // The failed attempt's record is on origin, and it still holds the stop.
    assert.match(subjectOnOrigin(w), /^Record a failed plan-review attempt/);
    assert.equal(recordOnOrigin(w).stopped?.reason, "budget");
    assert.equal(await needsHuman(w), true);
  });
});

describe("winch run: a review without a verdict (#37, round 1)", () => {
  it("stays at the same station and round, and ends as a failure with a sentence", async () => {
    const w = world();
    const first = agentWith({ ...WHOLE_RUN, review: [{}] });
    const result = await runIn(w, first);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /^winch run: review \(round 1\) of item 1 completed, but what it committed does not make it done/m,
    );
    assert.equal(recordOnOrigin(w).rounds.codeReview.length, 1);
    assert.equal(stopComments(w).length, 0);

    const second = agentWith({ review: [{}] });
    assert.equal((await runIn(w, second)).code, 1);
    assert.deepEqual(starts(second.seen()), ["review round 1"]);
    assert.equal(recordOnOrigin(w).rounds.codeReview.length, 1);
  });
});

/** Adds or changes a file on the item branch on origin, as a person would. */
function addOnBranch(w: World, path: string, content: string): void {
  const dir = mkdtempSync(join(w.r.root, "person-"));
  git(w.r.root, "clone", "--quiet", "--branch", BRANCH, w.r.origin, dir);
  writeFile(join(dir, path), content);
  git(dir, "add", "--", path);
  git(dir, "commit", "--quiet", "-m", "Change on the branch");
  git(dir, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The steps without `phase`: a run ends right after the plan is admitted. */
function withoutPhase(): Record<string, StepDefinition> {
  const { phase: _, ...steps } = STAND_IN_STEPS;
  return steps;
}

const VALID_APPROVE =
  "# Plan review\n\nVerdict: approve\n\n## Findings\n\nnone\n";
const CRITICAL = "### F1. critical — t\n\nWhere: a\nWhat: b\nWhy: c\nFix: d\n";

describe("winch run: the plan review and the admission (#40)", () => {
  it("commits an approve with winch's block over the agent's, and the admission with the SHA-256 of the plan it judged, in one commit", async () => {
    const w = world();
    const agent = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [
        {
          review: `---\nplan-sha256: ${"0".repeat(64)}\nround: 7\nprofile: "mine"\n---\n${VALID_APPROVE}`,
        },
      ],
    });
    const result = await runIn(w, agent, { steps: withoutPhase() });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /reached phase 1, and this winch does not have the step phase yet/,
    );
    const commit = git(
      w.r.origin,
      "log",
      "-1",
      "--format=%H",
      `refs/heads/${BRANCH}`,
      "--",
      `${ITEM_DIR}/plan-review.md`,
    );
    const plan = git(w.r.origin, "show", `${commit}:${ITEM_DIR}/plan.md`);
    const planSha = sha256(`${plan}\n`);
    const record = JSON.parse(
      git(w.r.origin, "show", `${commit}:${RECORD}`),
    ) as ExecutionRecord;
    assert.deepEqual(record.admission, {
      planSha256: planSha,
      way: "review",
      round: 1,
    });
    assert.equal(
      `${git(w.r.origin, "show", `${commit}:${ITEM_DIR}/plan-review.md`)}\n`,
      `---\nplan-sha256: ${planSha}\nround: 1\nprofile: "opus-sub"\n---\n${VALID_APPROVE}`,
    );
    assert.deepEqual(recordOnOrigin(w).admission, record.admission);
  });

  for (const [name, review] of [
    [
      "request-changes and no critical finding",
      "# R\n\nVerdict: request-changes\n\n## Findings\n\nnone\n",
    ],
    [
      "approve beside a critical finding",
      `# R\n\nVerdict: approve\n\n## Findings\n\n${CRITICAL}`,
    ],
    [
      "a verdict in two places",
      `# R\n\nVerdict: approve\n\n## Findings\n\nnone\n\nVerdict: approve\n`,
    ],
    [
      "a finding without a level",
      "# R\n\nVerdict: request-changes\n\n## Findings\n\n### F1. major — t\n\nWhere: a\nWhat: b\nWhy: c\nFix: d\n",
    ],
  ] as const) {
    it(`does not commit a plan-review.md with ${name}, admits nothing, and stops once the attempts are used up`, async () => {
      const w = world("{ rounds: 3, fix-attempts: 0 }");
      const agent = agentWith({
        plan: [{ phases: 1 }],
        "plan-review": [{ review }],
      });
      const result = await runIn(w, agent);
      assert.equal(result.code, 1);
      assert.deepEqual(starts(agent.seen()), ["plan", "plan-review round 1"]);
      assert.match(
        result.stderr,
        /plan-review\.md is not a review winch can count:/,
      );
      assert.equal(
        git(
          w.r.origin,
          "log",
          "--format=%H",
          `refs/heads/${BRANCH}`,
          "--",
          `${ITEM_DIR}/plan-review.md`,
        ),
        "",
      );
      const record = recordOnOrigin(w);
      assert.equal(record.admission, null);
      assert.deepEqual(record.stopped, {
        reason: "invalid-review",
        step: "plan-review",
        round: 1,
      });
    });
  }

  it("attempts an invalid review again with review-check.txt, within limits.fix-attempts", async () => {
    const w = world("{ rounds: 3, fix-attempts: 1 }");
    const agent = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [
        { review: `# R\n\nVerdict: approve\n\n## Findings\n\n${CRITICAL}` },
        { verdict: "approve" },
      ],
    });
    const result = await runIn(w, agent, { steps: withoutPhase() });
    assert.match(
      result.stderr,
      /^winch run: invalid-review is the agent's to repair: plan-review \(round 1\) is attempted again \(1 of 1\)$/m,
    );
    const reviews = agent.seen().filter((seen) => seen.step === "plan-review");
    assert.deepEqual(
      reviews.map(({ round }) => round),
      ["1", "1"],
    );
    assert.equal(reviews[0]?.reviewCheck, null);
    // winch's own check of the file the first attempt left, with the line and the rule.
    assert.match(
      reviews[1]?.reviewCheck ?? "",
      /^plan-review\.md is not a review winch can count:\n- line 8: the verdict is approve, but F1 \(line 12\) is critical; approve only with no critical finding\n$/,
    );
    // The invalid attempt was counted in the working tree only: no commit records it.
    assert.doesNotMatch(
      git(w.r.origin, "log", "--format=%s", `refs/heads/${BRANCH}`),
      /^Record a failed plan-review attempt/m,
    );
    assert.equal(recordOnOrigin(w).admission?.round, 1);
  });

  it("gives the plan written again plan-review.md in the item folder, in the round of the review", async () => {
    const w = world();
    const agent = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "request-changes" }, { verdict: "approve" }],
    });
    await runIn(w, agent, { steps: withoutPhase() });
    assert.deepEqual(
      agent
        .seen()
        .map(({ step, round, planReview }) => [step, round, planReview]),
      [
        ["plan", null, false],
        ["plan-review", "1", false],
        ["plan", "1", true],
        // winch removes the last round's review before the reviewer starts.
        ["plan-review", "2", false],
      ],
    );
    assert.equal(recordOnOrigin(w).admission?.round, 2);
  });

  it("does not take an admission the reviewer wrote into the record beside its request-changes", async () => {
    const w = world();
    const agent = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [
        { verdict: "request-changes", forgeAdmission: true },
        { verdict: "approve" },
      ],
    });
    await runIn(w, agent, { steps: withoutPhase() });
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "plan round 1",
      "plan-review round 2",
    ]);
    assert.equal(recordOnOrigin(w).admission?.round, 2);
  });

  it("sets admission to null with a request-changes of a later round", async () => {
    const w = world();
    const first = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
    });
    await runIn(w, first, { steps: withoutPhase() });
    assert.equal(recordOnOrigin(w).admission?.round, 1);
    const plan = onOrigin(w.r, `${ITEM_DIR}/plan.md`);
    addOnBranch(w, `${ITEM_DIR}/plan.md`, `${plan}\nChanged by a person.\n`);

    const second = agentWith({
      "plan-review": [{ verdict: "request-changes" }],
      plan: [{ exit: 3 }],
    });
    await runIn(w, second, { steps: withoutPhase() });
    assert.deepEqual(starts(second.seen()), [
      "plan-review round 2",
      "plan round 2",
    ]);
    const review = git(
      w.r.origin,
      "log",
      "-1",
      "--format=%H",
      `refs/heads/${BRANCH}`,
      "--",
      `${ITEM_DIR}/plan-review.md`,
    );
    const record = JSON.parse(
      git(w.r.origin, "show", `${review}:${RECORD}`),
    ) as ExecutionRecord;
    assert.match(
      git(w.r.origin, "show", `${review}:${ITEM_DIR}/plan-review.md`),
      /^round: 2$[\s\S]*^Verdict: request-changes$/m,
    );
    assert.equal(record.admission, null);
  });

  it("puts the committed review back when an attempt of a later round leaves none", async () => {
    const w = world("{ rounds: 3, fix-attempts: 0 }");
    const agent = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "request-changes" }, { exit: 3 }],
    });
    const result = await runIn(w, agent, { steps: withoutPhase() });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "plan round 1",
      "plan-review round 2",
    ]);
    assert.match(
      result.stderr,
      /winch removed .*plan-review\.md before the agent started/,
    );
    assert.equal(
      git(
        w.r.work,
        "status",
        "--porcelain",
        "--",
        `${ITEM_DIR}/plan-review.md`,
      ),
      "",
    );
  });

  it("keeps the admission out of the record when the commit of the approving review fails", async () => {
    const w = world("{ rounds: 3, fix-attempts: 0 }");
    const first = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve", lockBranch: true }],
    });
    const one = await runIn(w, first, { steps: withoutPhase() });
    assert.equal(one.code, 1);
    assert.match(one.stdout, /^Outcome: failed \(publish-failed\)$/m);
    // In the working tree the record is back at the start of the attempt: no admission.
    const here = JSON.parse(
      readFileSync(join(w.r.work, RECORD), "utf8"),
    ) as ExecutionRecord;
    assert.equal(here.admission, null);

    // Once git lets go of the branch, the review is done again and admits with its commit.
    rmSync(join(w.r.work, ".git", "refs", "heads", `${BRANCH}.lock`), {
      force: true,
    });
    const second = agentWith({ "plan-review": [{ verdict: "approve" }] });
    await runIn(w, second, { steps: withoutPhase() });
    assert.deepEqual(starts(second.seen()), ["plan-review round 1"]);
    // No commit on the branch holds an admission without the review that admits.
    for (const commit of git(
      w.r.origin,
      "rev-list",
      `refs/heads/${BRANCH}`,
    ).split("\n")) {
      if (git(w.r.origin, "ls-tree", commit, "--", RECORD) === "") continue;
      const record = JSON.parse(
        git(w.r.origin, "show", `${commit}:${RECORD}`),
      ) as ExecutionRecord;
      if (record.admission == null) continue;
      assert.notEqual(
        git(w.r.origin, "ls-tree", commit, "--", `${ITEM_DIR}/plan-review.md`),
        "",
        commit,
      );
    }
    assert.equal(recordOnOrigin(w).admission?.round, 1);
  });

  it("fails a review that changed plan.md, out of bounds, and admits nothing", async () => {
    const w = world();
    const agent = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve", editPlan: true }],
    });
    const result = await runIn(w, agent, { steps: withoutPhase() });
    assert.equal(result.code, 1);
    const record = recordOnOrigin(w);
    assert.equal(record.admission, null);
    assert.equal(record.stopped?.reason, "out-of-bounds");
  });

  it("does not start a phase when plan.md differs from admission.planSha256: the changed plan is reviewed in a new round", async () => {
    const w = world();
    const first = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
    });
    await runIn(w, first, { steps: withoutPhase() });
    const admitted = recordOnOrigin(w).admission;
    assert.equal(admitted?.round, 1);
    const plan = onOrigin(w.r, `${ITEM_DIR}/plan.md`);
    addOnBranch(
      w,
      `${ITEM_DIR}/plan.md`,
      `${plan.replace("The item is done.", "The item is done, changed.")}\n`,
    );

    const second = agentWith({
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ verdict: "approve" }],
    });
    const result = await runIn(w, second);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(second.seen()).slice(0, 2), [
      "plan-review round 2",
      "phase phase 1",
    ]);
    assert.notEqual(
      recordOnOrigin(w).admission?.planSha256,
      admitted?.planSha256,
    );
  });

  it("refuses a review when the working tree's plan.md is not the committed one, before any agent", async () => {
    const w = world();
    const first = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ exit: 3 }],
    });
    const { "plan-review": _, ...withoutReview } = STAND_IN_STEPS;
    await runIn(w, first, { steps: withoutReview });
    writeFile(join(w.r.work, ITEM_DIR, "plan.md"), "# Changed by hand\n");
    const result = await runIn(w, first);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /the step plan-review judges the committed plan, and \.winch\/items\/1-add-a-greeting\/plan\.md in the working tree is not the one/,
    );
    assert.deepEqual(starts(first.seen()), ["plan"]);
  });
});

describe("winch run: a review started again (#40)", () => {
  it("completes a repeated review that writes the same bytes as the interrupted one left uncommitted", async () => {
    const w = world();
    const first = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve", same: true, writeThenHang: true }],
    });
    const pending = runIn(w, first, { steps: withoutPhase() });
    const left = join(w.r.work, ITEM_DIR, "plan-review.md");
    for (let tries = 0; tries < 800; tries += 1) {
      if (existsSync(left)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.kill(process.pid, "SIGINT");
    assert.equal((await pending).code, 130);
    const written = readFileSync(left, "utf8");

    const second = agentWith({
      "plan-review": [{ verdict: "approve", same: true }],
    });
    const result = await runIn(w, second, { steps: withoutPhase() });
    assert.match(
      result.stderr,
      /winch removed .*plan-review\.md before the agent started/,
    );
    assert.deepEqual(starts(second.seen()), ["plan-review round 1"]);
    assert.equal(recordOnOrigin(w).admission?.round, 1);
    assert.ok(
      onOrigin(w.r, `${ITEM_DIR}/plan-review.md`).endsWith(written.trimEnd()),
    );
  });

  it("does not take a plan-review.md that stood uncommitted in the item folder as the reviewer's", async () => {
    const w = world();
    const first = agentWith({ plan: [{ phases: 1 }] });
    const { "plan-review": _, ...withoutReview } = STAND_IN_STEPS;
    await runIn(w, first, { steps: withoutReview });
    writeFile(join(w.r.work, ITEM_DIR, "plan-review.md"), VALID_APPROVE);
    // The reviewer exits 0 and writes nothing.
    const second = agentWith({ "plan-review": [{ exit: 0 }] });
    const result = await runIn(w, second, { steps: withoutPhase() });
    assert.equal(result.code, 1);
    const record = recordOnOrigin(w);
    assert.equal(record.admission, null);
    assert.equal(record.stopped?.reason, "no-artifact");
  });
});

describe("winch run: an incomplete committed plan (#40, left by the review of #37)", () => {
  it("keeps the run at plan when the plan on the branch is not complete", async () => {
    const w = world();
    // A plan attempt that fails commits requirements.md with its record, and stops the run.
    const first = agentWith({ plan: [{ exit: 1 }] });
    assert.equal((await runIn(w, first)).code, 1);
    addOnBranch(
      w,
      `${ITEM_DIR}/plan.md`,
      "# Plan\n\n## Open questions\n\nnone\n",
    );

    const second = agentWith({
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
    });
    await runIn(w, second, { steps: withoutPhase() });
    assert.deepEqual(
      second.seen().map(({ step, completeness }) => [step, completeness]),
      [
        ["plan", true],
        ["plan-review", false],
      ],
    );
  });
});

describe("winch run: the phases of an admitted plan (#43)", () => {
  /** The registered steps, with stand-ins only for the steps after the phases. */
  const REAL: Record<string, StepDefinition> = {
    ...STEPS,
    review: STAND_IN_STEPS.review as StepDefinition,
    fix: STAND_IN_STEPS.fix as StepDefinition,
  };

  /** A world whose setup lists these checks and has these limits. */
  function worldWith(
    checks: readonly string[],
    limits = "{ rounds: 3, fix-attempts: 2 }",
  ): World {
    const r = makeRepos({
      [SETUP_PATH]: `${SETUP}checks: [${checks.map((c) => JSON.stringify(c)).join(", ")}]\nlimits: ${limits}\n`,
    });
    repos.push(r);
    return { r, tracker: trackerWith(), host: new MemoryHost() };
  }

  function phaseFile(w: World, commit: string, phase: number): string {
    return git(w.r.origin, "show", `${commit}:${ITEM_DIR}/phases/${phase}.md`);
  }

  /** The paths git lists in the working tree, untracked ones included, ignored ones not. */
  function dirty(w: World): string {
    return git(w.r.work, "status", "--porcelain", "--untracked-files=all");
  }

  it("gives a two-phase plan two phase commits in order through the registered phase step, each recorded in phases with winch's block and checks", async () => {
    const w = worldWith(["true"]);
    const agent = agentWith(WHOLE_RUN);
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "phase phase 1",
      "phase phase 2",
      "review round 1",
    ]);
    const record = recordOnOrigin(w);
    const [one, two] = record.phases;
    assert.equal(record.phases.length, 2);
    assert.ok(one?.commit && two?.commit);
    // In order: phase 1's commit comes before phase 2's on the branch.
    git(w.r.origin, "merge-base", "--is-ancestor", one.commit, two.commit);
    for (const entry of record.phases) {
      const commit = entry.commit as string;
      assert.equal(
        git(w.r.origin, "log", "-1", "--format=%s", commit),
        `Add phase ${entry.phase} of item 1`,
      );
      // The phase's change is in the commit that finished it.
      assert.match(
        git(w.r.origin, "show", `${commit}:phase-${entry.phase}.txt`),
        /^attempt \d+$/,
      );
      const file = phaseFile(w, commit, entry.phase);
      assert.ok(
        file.startsWith(
          `---\nphase: ${entry.phase}\nattempt: 1\nplan-sha256: ${record.admission?.planSha256}\nprofile: "opus-sub"\n---\n# Phase ${entry.phase}, attempt `,
        ),
        file,
      );
      assert.match(
        file,
        /\n## Checks by winch\n\nwinch ran the checks of \.winch\/setup\.yaml from origin\/main at [0-9a-f]{40} after the agent exited, each through \/bin\/sh -c in the repository root, and stopped at the first red one\.\n\n\| Command \| Result \| Time \|\n\| ------- \| ------ \| ---- \|\n\| `true` \| exit 0 \| \d+\.\d s \|\n\n`true` printed nothing\.$/,
      );
    }
    assert.equal(dirty(w), "");
  });

  it("attempts a phase with red checks again with checks.txt, counts it in the record, stops when limits.fix-attempts is used up, and a resume in the same clone does not reset the count", async () => {
    const w = worldWith(
      ["test ! -e red.txt", "true"],
      "{ rounds: 3, fix-attempts: 1 }",
    );
    // An attempt beyond the ones the limit allows exits 9 at once, so a count that does not grow
    // ends the run with agent-exit instead of attempting the phase for ever (review of #59,
    // ruling 5).
    const first = agentWith({
      ...WHOLE_RUN,
      phase: [{ red: true }, { red: true }, { exit: 9 }],
    });
    const result = await runIn(w, first, { steps: REAL });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(first.seen()).slice(2), [
      "phase phase 1",
      "phase phase 1",
    ]);
    const [, , red, again] = first.seen();
    assert.equal(red?.checks, null);
    assert.match(again?.checks ?? "", /^\$ test ! -e red\.txt\nred: exit 1 /m);
    assert.match(
      again?.checks ?? "",
      /^\$ true\nnot run: an earlier command was red$/m,
    );
    assert.equal(again?.patch, true);
    assert.match(
      result.stderr,
      /^winch run: checks-failed is the agent's to repair: phase 1 is attempted again \(1 of 1\)$/m,
    );
    assert.match(
      result.stderr,
      /^winch run: stopped at phase for item 1: phase 1 failed after 1 more attempt \(checks-failed\): the checks were red: test ! -e red\.txt: red: exit 1 [^\n]*\nphase 1 has used 1 of limits\.fix-attempts, 1$/m,
    );
    // The stop committed the count with the record.
    assert.deepEqual(recordOnOrigin(w).phases, [
      { phase: 1, commit: null, fixAttempts: 1, humanCheck: null },
    ]);
    assert.equal(recordOnOrigin(w).stopped?.reason, "checks-failed");
    assert.equal(stopComments(w).length, 1);

    // The same clone, started again: one attempt, and its red checks stop the run at once.
    const second = agentWith({ phase: [{ red: true }, { exit: 9 }] });
    const resumed = await runIn(w, second, { steps: REAL });
    assert.equal(resumed.code, 1);
    assert.deepEqual(starts(second.seen()), ["phase phase 1"]);
    assert.doesNotMatch(resumed.stderr, /is attempted again/);
    assert.match(
      resumed.stderr,
      /^winch run: stopped at phase for item 1: phase 1 failed after 1 more attempt \(checks-failed\)/m,
    );
    assert.equal(recordOnOrigin(w).phases[0]?.fixAttempts, 1);

    // A green attempt after the count was used up is the phase done, with the count kept.
    const third = agentWith({ phase: [{}], review: [{ verdict: "approve" }] });
    const green = await runIn(w, third, { steps: REAL });
    assert.equal(green.code, 0, green.stderr);
    const done = recordOnOrigin(w).phases[0];
    assert.equal(done?.fixAttempts, 1);
    assert.match(phaseFile(w, done?.commit as string, 1), /^attempt: 2$/m);
  });

  it("stops without using a fix attempt when the checks cannot run as winch runs them", async () => {
    const w = worldWith(["true", "winch-no-such-tool-43"]);
    // A second attempt exits 9 at once, so a run that attempted the phase again ends with
    // agent-exit instead of attempting it for ever (review of #59, ruling 5).
    const agent = agentWith({ ...WHOLE_RUN, phase: [{}, { exit: 9 }] });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()).slice(2), ["phase phase 1"]);
    assert.doesNotMatch(result.stderr, /is attempted again/);
    assert.match(
      result.stderr,
      /^winch run: stopped at phase for item 1: phase 1 failed \(checks-environment\): the checks could not run as winch runs them \(the shell could not run or find a command, or a signal winch did not send ended it\): winch-no-such-tool-43: red: exit 127 /m,
    );
    const record = recordOnOrigin(w);
    assert.deepEqual(record.phases, [
      { phase: 1, commit: null, fixAttempts: 0, humanCheck: null },
    ]);
    assert.equal(record.stopped?.reason, "checks-environment");
    assert.match(
      stopComments(w)[0] ?? "",
      /the stopped attempt used no fix attempt/,
    );
    // Nothing of the phase is on the branch, and the working tree is back at the start.
    assert.throws(() => git(w.r.origin, "show", `${originTip(w)}:phase-1.txt`));
    assert.equal(dirty(w), "");
    // The failed attempt commits nothing of its own: the stop commits its record (review of
    // #59, ruling 5).
    assert.match(
      result.stderr,
      /^winch step: nothing was committed or published; the record of this attempt is in \S+execution-record\.json in the working tree$/m,
    );
    assert.deepEqual(
      git(w.r.origin, "log", "-2", "--format=%s", "winch/1-add-a-greeting")
        .trim()
        .split("\n"),
      [
        "Stop the run of item 1 at phase: checks-environment",
        "Record the publishing of item 1",
      ],
    );
  });

  it("does not commit a phase whose ## Stop is not empty, commits its file for a person, and stops the run; a later run does the phase again", async () => {
    const w = worldWith(["true"]);
    const why =
      "C1 needs .github/workflows/ci.yml changed, which no phase may change.";
    const agent = agentWith({
      ...WHOLE_RUN,
      phase: [{}, { stop: why, result: "status: stop\nagain: 1" }],
    });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()).slice(2), [
      "phase phase 1",
      "phase phase 2",
    ]);
    const record = recordOnOrigin(w);
    assert.equal(record.phases[0]?.commit !== null, true);
    assert.deepEqual(record.phases[1], {
      phase: 2,
      commit: null,
      fixAttempts: 0,
      humanCheck: null,
    });
    assert.deepEqual(record.stopped, {
      reason: "phase-stop",
      step: "phase",
      round: null,
    });
    // The file is on the branch for a person; the phase's change is not.
    const file = onOrigin(w.r, `${ITEM_DIR}/phases/2.md`);
    assert.match(
      file,
      new RegExp(`^## Stop\\n\\n${why.replaceAll(".", "\\.")}$`, "m"),
    );
    assert.match(
      stopComments(w, "Question")[0] ?? "",
      /, and attempts the phase again from its start, whether or not anything was changed\.$/m,
    );
    assert.match(
      file,
      /^winch did not run the checks of [^\n]*: the phase stopped \(its "## Stop" is not empty\), so it cannot count as done\.$/m,
    );
    assert.throws(() => git(w.r.origin, "show", `${originTip(w)}:phase-2.txt`));
    const questions = stopComments(w, "Question");
    assert.equal(questions.length, 1);
    assert.match(
      questions[0] ?? "",
      /^- phase 2 stopped\\: \S*phases\/2\.md says under /m,
    );
    assert.match(
      questions[0] ?? "",
      /C1 needs \.github\/workflows\/ci\.yml changed/,
    );
    // The phases its again: line names reach the person with the reason (#74).
    assert.match(
      questions[0] ?? "",
      /Phases to attempt again, as its "again\\?:" line names them\\?: 1$/m,
    );
    // A real stop asks for a change; only a malformed file needs none.
    assert.match(questions[0] ?? "", /change what its stop is about/);
    assert.doesNotMatch(questions[0] ?? "", /needs no repair/);
    assert.equal(await needsHuman(w), true);
    assert.equal(dirty(w), "");

    // The next run starts phase 2 afresh, with the stopped change as failed-attempt.patch.
    const second = agentWith({ phase: [{}], review: [{ verdict: "approve" }] });
    const resumed = await runIn(w, second, { steps: REAL });
    assert.equal(resumed.code, 0, resumed.stderr);
    const [restart] = second.seen();
    assert.equal(restart?.phase, "2");
    assert.equal(restart?.phaseFile, false);
    assert.equal(restart?.patch, true);
    assert.equal(recordOnOrigin(w).stopped, null);
    assert.equal(await needsHuman(w), false);
  });

  it("does not commit a phase whose file has no result field, though its ## Stop says none, and stops the run with a question that names the missing field; a later run does the phase again (#74)", async () => {
    const w = worldWith(["true"]);
    const agent = agentWith({ ...WHOLE_RUN, phase: [{}, { result: "" }] });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()).slice(2), [
      "phase phase 1",
      "phase phase 2",
    ]);
    const record = recordOnOrigin(w);
    assert.deepEqual(record.phases[1], {
      phase: 2,
      commit: null,
      fixAttempts: 0,
      humanCheck: null,
    });
    assert.deepEqual(record.stopped, {
      reason: "phase-stop",
      step: "phase",
      round: null,
    });
    // The file is on the branch for a person; the phase's change is not.
    const file = onOrigin(w.r, `${ITEM_DIR}/phases/2.md`);
    assert.match(file, /^## Stop\n\nnone$/m);
    assert.match(
      file,
      /^winch did not run the checks of [^\n]*: the phase's file holds no result winch can count\.$/m,
    );
    assert.throws(() => git(w.r.origin, "show", `${originTip(w)}:phase-2.txt`));
    const questions = stopComments(w, "Question");
    assert.equal(questions.length, 1);
    const [question = ""] = questions;
    assert.match(
      question,
      /^- phase 2 does not count as done\\: \S*phases\/2\.md holds no result winch can count/m,
    );
    assert.match(question, /the file has no result field/);
    // Nothing of a real stop's words: its `## Stop` says none.
    assert.doesNotMatch(question, /says under|what its stop is about/);
    assert.match(question, /The file itself needs no repair/);
    assert.equal(await needsHuman(w), true);

    const second = agentWith({ phase: [{}], review: [{ verdict: "approve" }] });
    const resumed = await runIn(w, second, { steps: REAL });
    assert.equal(resumed.code, 0, resumed.stderr);
    const [restart] = second.seen();
    assert.equal(restart?.phase, "2");
    assert.equal(restart?.patch, true);
    assert.equal(recordOnOrigin(w).stopped, null);
  });

  it("sends the run back to plan on a ## Stop with Route: plan, and reviews and admits the new plan before any further phase, from the earliest phase it names", async () => {
    const w = worldWith(["true"]);
    const agent = agentWith({
      plan: [{ phases: 2 }, { phases: 2, redo: [1] }],
      "plan-review": [{ verdict: "approve" }],
      phase: [
        {},
        {
          stop: "The plan's phase 2 needs a module phase 1 did not make.",
          back: true,
        },
        {},
      ],
      review: [{ verdict: "approve" }],
    });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "phase phase 1",
      "phase phase 2",
      "plan",
      "plan-review round 2",
      "phase phase 1",
      "phase phase 2",
      "review round 1",
    ]);
    assert.match(result.stdout, /^Run: phase 2 sends item 1 back to plan$/m);
    const plans = agent.seen().filter((seen) => seen.step === "plan");
    assert.equal(plans[0]?.back, null);
    assert.equal(
      plans[1]?.back,
      `Sent back by phase 2: ${ITEM_DIR}/phases/2.md says under "## Stop" why the plan cannot be carried out as it stands. Phase 1 is done.`,
    );
    const record = recordOnOrigin(w);
    assert.equal(record.admission?.round, 2);
    assert.equal(record.rounds.planReview.length, 2);
    const plan = createHash("sha256")
      .update(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`)
      .digest("hex");
    assert.equal(record.admission?.planSha256, plan);
    // Both phases were done again under the new plan.
    for (const entry of record.phases) {
      assert.match(
        phaseFile(w, entry.commit as string, entry.phase),
        new RegExp(`^plan-sha256: ${plan}$`, "m"),
      );
    }
  });

  it("goes on from the phase that sent the run back when the new plan names no finished phase to do again", async () => {
    const w = worldWith(["true"]);
    const agent = agentWith({
      plan: [{ phases: 2 }, { phases: 2 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}, { stop: "Phase 2 needs another order.", back: true }, {}],
      review: [{ verdict: "approve" }],
    });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.seen()).slice(4), [
      "plan",
      "plan-review round 2",
      "phase phase 2",
      "review round 1",
    ]);
    // The new plan's phase 2 starts afresh: the patch of the attempt made under the old plan was
    // removed with the admission (review of #59, finding 5).
    const phase2 = agent
      .seen()
      .filter((seen) => seen.step === "phase" && seen.phase === "2");
    assert.equal(phase2.length, 2);
    assert.equal(phase2[1]?.patch, false);
    assert.match(
      result.stderr,
      /^winch step: the admitted plan keeps phase 1 of the record as done; the run goes on with phase 2$/m,
    );
  });

  it("removes the patch of a dropped phase when the admission is committed, also when its push fails (review of #59, round 2, finding 3)", async () => {
    const w = worldWith(["true"]);
    // origin refuses the plan review that admits the plan written after the way back, and
    // nothing else: only that commit's tree holds a phase's file.
    const hook = join(w.r.origin, "hooks", "pre-receive");
    writeFile(
      hook,
      '#!/bin/sh\nwhile read old new ref; do\n  case "$(git log -1 --format=%s "$new")" in "Add the plan-review"*)\n    if git ls-tree -r --name-only "$new" | grep -q /phases/; then echo "refused by the test" >&2; exit 1; fi;;\n  esac\ndone\nexit 0\n',
    );
    chmodSync(hook, 0o755);
    const agent = agentWith({
      plan: [{ phases: 2 }, { phases: 2 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}, { stop: "Phase 2 needs another order.", back: true }],
    });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /publish-failed/);
    assert.match(
      result.stderr,
      /^winch step: the admitted plan keeps phase 1 of the record as done; the run goes on with phase 2$/m,
    );
    rmSync(hook);
    const second = agentWith({
      phase: [{}],
      review: [{ verdict: "approve" }],
    });
    const resumed = await runIn(w, second, { steps: REAL });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.deepEqual(starts(second.seen()), [
      "phase phase 2",
      "review round 1",
    ]);
    assert.equal(second.seen()[0]?.patch, false);
  });

  it("gives a plan written again after the way back its own attempts for an incomplete plan (review of #59, finding 9)", async () => {
    const w = worldWith(["true"], "{ rounds: 3, fix-attempts: 1 }");
    const agent = agentWith({
      plan: [
        { incomplete: true },
        { phases: 2 },
        { incomplete: true },
        { phases: 2 },
      ],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}, { stop: "Phase 2 needs another order.", back: true }, {}],
      review: [{ verdict: "approve" }],
    });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan",
      "plan-review round 1",
      "phase phase 1",
      "phase phase 2",
      "plan",
      "plan",
      "plan-review round 2",
      "phase phase 2",
      "review round 1",
    ]);
  });

  it("says what the next run does when the way back's commit cannot be pushed, and the next run in that clone writes the plan again (review of #59, finding 9)", async () => {
    const w = worldWith(["true"]);
    // origin refuses the commit that sends the run back, and nothing else.
    const hook = join(w.r.origin, "hooks", "pre-receive");
    writeFile(
      hook,
      '#!/bin/sh\nwhile read old new ref; do\n  case "$(git log -1 --format=%s "$new")" in "Send item"*) echo "refused by the test" >&2; exit 1;; esac\ndone\nexit 0\n',
    );
    chmodSync(hook, 0o755);
    const agent = agentWith({
      ...WHOLE_RUN,
      phase: [{}, { stop: "Phase 2 needs another order.", back: true }],
    });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /^winch run: phase 2 sends the run back to plan, and the commit of \S+phases\/2\.md could not be pushed: [\s\S]*; the next run in this clone goes on from that commit and writes the plan again, and pushes it with the plan; a run in another clone attempts phase 2 again$/m,
    );
    rmSync(hook);
    const second = agentWith({
      plan: [{ phases: 3 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ verdict: "approve" }],
    });
    const resumed = await runIn(w, second, { steps: REAL });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.deepEqual(starts(second.seen()), [
      "plan",
      "plan-review round 2",
      "phase phase 2",
      "phase phase 3",
      "review round 1",
    ]);
    assert.match(second.seen()[0]?.back ?? "", /^Sent back by phase 2: /);
  });

  it("stops at plan with rounds when a phase sends the run back and the plan review loop has no round left", async () => {
    const w = worldWith(["true"], "{ rounds: 1, fix-attempts: 2 }");
    const agent = agentWith({
      ...WHOLE_RUN,
      phase: [{ stop: "Phase 1 cannot be done as planned.", back: true }],
    });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "phase phase 1",
    ]);
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "rounds",
      step: "plan",
      round: 1,
    });
  });

  it("commits a phase with a condition a person checks, then stops with a question naming it; the next run goes on", async () => {
    const w = worldWith(["true"]);
    const agent = agentWith({ ...WHOLE_RUN, plan: [{ phases: 2, human: 1 }] });
    const result = await runIn(w, agent, { steps: REAL });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()).slice(2), ["phase phase 1"]);
    const record = recordOnOrigin(w);
    assert.ok(record.phases[0]?.commit);
    assert.deepEqual(record.stopped, {
      reason: "human-check",
      step: "phase",
      round: null,
    });
    const questions = stopComments(w, "Question");
    assert.equal(questions.length, 1);
    assert.match(questions[0] ?? "", /^- part 1 reads well$/m);
    assert.match(
      questions[0] ?? "",
      /winch does not record that a person checked a condition/,
    );
    assert.match(questions[0] ?? "", /This run finished\\: [^\n]*phase 1\./);
    // Not "stops again while the cause still holds": nothing asks again (review of #59, finding 8).
    assert.match(
      questions[0] ?? "",
      /, and goes on with the phase after it\\: winch does not record that a person checked a condition\.$/m,
    );

    const second = agentWith({ phase: [{}], review: [{ verdict: "approve" }] });
    const resumed = await runIn(w, second, { steps: REAL });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.deepEqual(starts(second.seen()), [
      "phase phase 2",
      "review round 1",
    ]);
  });
});

describe("winch run: the step fix on the registered steps (#46)", () => {
  const ASKS =
    "# Review: Add a greeting\n\nVerdict: request-changes\n\n## Ran\n\n- `hello` → exit 1\n\n## Findings\n\n### F1. critical — hello fails — status: open\n\nWhere: hello:1\nWhat: it exits 1.\nEvidence: `hello` exits 1 (under ## Ran).\nFix: exit 0.\n";
  const APPROVES =
    "# Review: Add a greeting\n\nVerdict: approve\n\n## Ran\n\n- `hello` → exit 0\n\n## Findings\n\n### F1. critical — hello fails — status: fixed\n\nWhere: hello:1\nWhat: it exits 1.\nEvidence: `hello` exits 0 now (under ## Ran).\nFix: exit 0.\n";

  it("attempts a fix whose answer winch refuses (skipped on a critical finding) again, with review-check.txt, and goes on to the next review once it answers", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2 }");
    const agent = agentWith({
      ...WHOLE_RUN,
      review: [{ review: ASKS }, { review: APPROVES }],
      fix: [
        { decisions: { 1: "skipped" }, files: { "hello.txt": "fixed\n" } },
        { decisions: { 1: "fixed" }, files: { "hello.txt": "fixed\n" } },
      ],
    });
    const result = await runIn(w, agent, { steps: STEPS, actions: ACTIONS });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "phase phase 1",
      "phase phase 2",
      "review round 1",
      "fix round 1",
      "fix round 1",
      "review round 2",
    ]);
    assert.match(
      result.stderr,
      /invalid-review is the agent's to repair: fix \(round 1\) is attempted again \(1 of 2\)/,
    );
    const [, second] = agent.seen().filter(({ step }) => step === "fix");
    assert.match(
      second?.reviewCheck ?? "",
      /F1 is critical, and a critical finding is not skipped/,
    );
    assert.equal(second?.patch, true);
    // The fix's commit holds its change and review.md with its answer; the approve commits nothing.
    assert.equal(onOrigin(w.r, "hello.txt"), "fixed");
    assert.match(onOrigin(w.r, `${ITEM_DIR}/review.md`), /^Decision: fixed$/m);
    assert.match(
      result.stdout,
      /^Run: item 1 is done: the review of round 2 approved$/m,
    );
  });

  it("attempts a fix that leaves review.md as it was again, with review-check.txt, counted in the round", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2 }");
    const agent = agentWith({
      ...WHOLE_RUN,
      review: [{ review: ASKS }, { review: APPROVES }],
      fix: [
        { same: true, files: { "hello.txt": "fixed\n" } },
        { decisions: { 1: "fixed" }, files: { "hello.txt": "fixed\n" } },
      ],
    });
    const result = await runIn(w, agent, { steps: STEPS, actions: ACTIONS });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.seen()).slice(-4), [
      "review round 1",
      "fix round 1",
      "fix round 1",
      "review round 2",
    ]);
    assert.match(
      result.stderr,
      /stale-artifact is the agent's to repair: fix \(round 1\) is attempted again \(1 of 2\)/,
    );
    const [, second] = agent.seen().filter(({ step }) => step === "fix");
    assert.match(
      second?.reviewCheck ?? "",
      /F1 is critical and open, and has no answer/,
    );
    // The fix's commit carries the count; the approve of round 2 commits nothing.
    assert.deepEqual(recordOnOrigin(w).rounds.codeReview, [
      { round: 1, fixAttempts: 1 },
    ]);
    // The stale attempt is not committed: no commit records a failed attempt of fix.
    assert.deepEqual(
      git(w.r.origin, "log", "--format=%s", BRANCH)
        .split("\n")
        .filter((subject) => subject.startsWith("Record a failed fix attempt")),
      [],
    );
  });

  it("stops a fix that leaves review.md as it was until no attempt is left, and says so in the resume text", async () => {
    const w = world("{ rounds: 3, fix-attempts: 1 }");
    const agent = agentWith({
      ...WHOLE_RUN,
      review: [{ review: ASKS }],
      fix: [{ same: true }, { same: true }],
    });
    const result = await runIn(w, agent, { steps: STEPS, actions: ACTIONS });
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(starts(agent.seen()).slice(-3), [
      "review round 1",
      "fix round 1",
      "fix round 1",
    ]);
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "stale-artifact",
      step: "fix",
      round: 1,
    });
    const comments = stopComments(w);
    const last = comments[comments.length - 1] ?? "";
    assert.match(
      last,
      /fix \(round 1\) failed after 1 more attempt \(stale-artifact\)/,
    );
    assert.match(
      last,
      /Repair what keeps fix from answering every critical finding of review\.md that is open or upheld/,
    );
    assert.match(last, /stops again at its first review\.md left as it was/);
    assert.doesNotMatch(
      last,
      /checks red|red checks|failure \(stale-artifact\)/,
    );
  });

  it("stops a fix that leaves review.md as it was and writes a reserved path as out-of-bounds, with no attempt again", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2 }");
    const agent = agentWith({
      ...WHOLE_RUN,
      review: [{ review: ASKS }],
      fix: [{ same: true, files: { ".github/workflows/x.yml": "on: push\n" } }],
    });
    const result = await runIn(w, agent, { steps: STEPS, actions: ACTIONS });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()).slice(-2), [
      "review round 1",
      "fix round 1",
    ]);
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "out-of-bounds",
      step: "fix",
      round: 1,
    });
    assert.deepEqual(recordOnOrigin(w).rounds.codeReview, [
      { round: 1, fixAttempts: 0 },
    ]);
    const [comment, ...more] = stopComments(w);
    assert.deepEqual(more, []);
    assert.match(comment ?? "", /fix \(round 1\) failed \(out-of-bounds\)/);
    assert.match(comment ?? "", /\.github\/workflows\/x\.yml/);
  });

  it("says how many attempts a fix made again when it stops on a cause it does not repair", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2 }");
    const agent = agentWith({
      ...WHOLE_RUN,
      review: [{ review: ASKS }],
      fix: [
        { same: true },
        { same: true, files: { ".github/workflows/x.yml": "on: push\n" } },
      ],
    });
    const result = await runIn(w, agent, { steps: STEPS, actions: ACTIONS });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()).slice(-3), [
      "review round 1",
      "fix round 1",
      "fix round 1",
    ]);
    assert.equal(recordOnOrigin(w).stopped?.reason, "out-of-bounds");
    const [comment] = stopComments(w);
    assert.match(
      comment ?? "",
      /fix \(round 1\) failed after 1 more attempt \(out-of-bounds\)/,
    );
  });

  it("goes request-changes → fix → approve on the real rows, exits 0 and commits nothing after the approve", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2 }");
    const agent = agentWith({
      ...WHOLE_RUN,
      review: [{ review: ASKS }, { review: APPROVES }],
      fix: [{ decisions: { 1: "fixed" }, files: { "hello.txt": "fixed\n" } }],
    });
    const result = await runIn(w, agent, { steps: STEPS, actions: ACTIONS });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.seen()).slice(-3), [
      "review round 1",
      "fix round 1",
      "review round 2",
    ]);
    // The approving review reviewed the tip of the item branch, which is the fix's commit: the
    // approve left review.md in the working tree and committed nothing.
    const tip = originTip(w);
    const approved = readFileSync(
      join(w.r.work, ITEM_DIR, "review.md"),
      "utf8",
    );
    assert.equal(readBlock(approved)?.get("commit"), tip);
    assert.match(approved, /^Verdict: approve$/m);
    // The fix's own commit holds its change and review.md with its answer; the records of its
    // publishing, of the pull request and of the comments follow it, before the review.
    const fix = git(
      w.r.origin,
      "log",
      "-1",
      "--format=%H",
      "--grep=^Add the fix of item 1$",
      tip,
    );
    assert.deepEqual(
      git(w.r.origin, "show", "--name-only", "--format=", fix)
        .split("\n")
        .filter((line) => line !== "")
        .sort(),
      [RECORD, `${ITEM_DIR}/review.md`, "hello.txt"].sort(),
    );
    assert.match(
      onOrigin(w.r, `${ITEM_DIR}/review.md`),
      /^Verdict: request-changes$/m,
    );
    assert.equal(recordOnOrigin(w).stopped, null);
  });

  it("with rounds: 3 stops at the third request-changes of the code review, after a plan review of two rounds", async () => {
    const w = world("{ rounds: 3, fix-attempts: 2 }");
    const agent = agentWith({
      ...WHOLE_RUN,
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "request-changes" }, { verdict: "approve" }],
      review: [{ review: ASKS }],
      fix: [{ decisions: { 1: "fixed" } }],
    });
    const result = await runIn(w, agent, { steps: STEPS, actions: ACTIONS });
    assert.equal(result.code, 1);
    assert.deepEqual(starts(agent.seen()), [
      "plan",
      "plan-review round 1",
      "plan round 1",
      "plan-review round 2",
      "phase phase 1",
      "review round 1",
      "fix round 1",
      "review round 2",
      "fix round 2",
      "review round 3",
    ]);
    const record = recordOnOrigin(w);
    assert.equal(record.rounds.planReview.length, 2);
    assert.equal(record.rounds.codeReview.length, 3);
    assert.deepEqual(record.stopped, {
      reason: "rounds",
      step: "fix",
      round: 3,
    });
    const [comment, ...more] = stopComments(w);
    assert.deepEqual(more, []);
    assert.match(
      comment ?? "",
      /code review loop has used 3 of limits\.rounds, 3/,
    );
    assert.equal(await needsHuman(w), true);
  });

  it("counts the fix's attempts in the record's round, so a later run does not start the count again", async () => {
    const w = world("{ rounds: 3, fix-attempts: 1 }");
    const skips = {
      ...WHOLE_RUN,
      review: [{ review: ASKS }],
      fix: [{ decisions: { 1: "skipped" } }],
    };
    const first = agentWith(skips);
    assert.equal(
      (await runIn(w, first, { steps: STEPS, actions: ACTIONS })).code,
      1,
    );
    assert.deepEqual(starts(first.seen()).slice(-3), [
      "review round 1",
      "fix round 1",
      "fix round 1",
    ]);
    assert.deepEqual(recordOnOrigin(w).rounds.codeReview, [
      { round: 1, fixAttempts: 1 },
    ]);
    assert.deepEqual(recordOnOrigin(w).stopped, {
      reason: "invalid-review",
      step: "fix",
      round: 1,
    });

    // A later run goes on at the fix with the count it left: one attempt, and the stop.
    const again = agentWith({ fix: [{ decisions: { 1: "skipped" } }] });
    const later = await runIn(w, again, { steps: STEPS, actions: ACTIONS });
    assert.equal(later.code, 1);
    assert.deepEqual(starts(again.seen()), ["fix round 1"]);
    assert.match(
      later.stderr,
      /the fix of code review round 1 has used 1 of limits\.fix-attempts, 1/,
    );
    // The stop counts the attempt made again from the record and names what failed.
    const comments = stopComments(w);
    const last = comments[comments.length - 1] ?? "";
    assert.match(
      last,
      /fix \(round 1\) failed after 1 more attempt \(invalid-review\)/,
    );
    assert.match(
      last,
      /Repair what keeps fix from answering every critical finding of review\.md that is open or upheld/,
    );
    assert.match(last, /stops again at its first refused answer/);
    assert.doesNotMatch(last, /checks red|red checks/);
    assert.deepEqual(recordOnOrigin(w).rounds.codeReview, [
      { round: 1, fixAttempts: 1 },
    ]);
  });
});
