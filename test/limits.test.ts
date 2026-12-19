import assert from "node:assert/strict";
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
import {
  budgetRefusal,
  fixAttemptRefusal,
  fixRoundRefusal,
  type Limits,
  roundRefusal,
} from "../src/limits.ts";
import {
  type ExecutionRecord,
  emptyRecord,
  parseRecord,
  RECORD_FILE,
  type ReviewRound,
} from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import {
  completePlan,
  type StandInBehaviour,
  standInAgent,
} from "./helpers/standin-agent.ts";
import {
  BRANCH,
  envWith,
  ITEM_DIR,
  journalLines,
  journalOf,
  onOrigin,
  step,
  trackerWith,
} from "./helpers/step-run.ts";

const scratch = mkdtempSync(join(tmpdir(), "winch-limits-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const NO_LIMITS: Limits = {
  rounds: null,
  fixAttempts: null,
  budgetUsd: null,
  checkSeconds: 600,
};

function roundsOf(count: number): ReviewRound[] {
  return Array.from({ length: count }, (_, index) => ({
    round: index + 1,
    fixAttempts: 0,
  }));
}

function recordWith(changes: Partial<ExecutionRecord>): ExecutionRecord {
  return { ...emptyRecord("1"), ...changes };
}

describe("one more round of a review loop", () => {
  const limits = { ...NO_LIMITS, rounds: 3 };

  it("may start one below the limit and not at it", () => {
    const below = recordWith({
      rounds: { planReview: roundsOf(2), codeReview: [] },
    });
    const at = recordWith({
      rounds: { planReview: roundsOf(3), codeReview: [] },
    });
    assert.equal(roundRefusal(below, limits, "planReview"), null);
    assert.equal(
      roundRefusal(at, limits, "planReview"),
      "the plan review loop has used 3 of limits.rounds, 3",
    );
  });

  it("counts each loop on its own: the rounds of plan review do not shorten code review", () => {
    const record = recordWith({
      rounds: { planReview: roundsOf(3), codeReview: roundsOf(2) },
    });
    assert.notEqual(roundRefusal(record, limits, "planReview"), null);
    assert.equal(roundRefusal(record, limits, "codeReview"), null);
    const full = recordWith({
      rounds: { planReview: roundsOf(2), codeReview: roundsOf(3) },
    });
    assert.equal(roundRefusal(full, limits, "planReview"), null);
    assert.equal(
      roundRefusal(full, limits, "codeReview"),
      "the code review loop has used 3 of limits.rounds, 3",
    );
  });

  it("is not limited when limits.rounds is left out", () => {
    const record = recordWith({
      rounds: { planReview: roundsOf(50), codeReview: roundsOf(50) },
    });
    assert.equal(roundRefusal(record, NO_LIMITS, "planReview"), null);
    assert.equal(roundRefusal(record, NO_LIMITS, "codeReview"), null);
  });
});

describe("one more attempt of the fix of a code review round (#46)", () => {
  const limits = { ...NO_LIMITS, fixAttempts: 2 };
  const record = recordWith({
    rounds: {
      planReview: [{ round: 1, fixAttempts: 2 }],
      codeReview: [
        { round: 1, fixAttempts: 2 },
        { round: 2, fixAttempts: 1 },
      ],
    },
    phases: [
      { phase: 1, commit: "a".repeat(40), fixAttempts: 2, humanCheck: null },
    ],
  });

  it("may start one below the limit and not at it, each round on its own", () => {
    assert.equal(fixRoundRefusal(record, limits, 2), null);
    assert.equal(
      fixRoundRefusal(record, limits, 1),
      "the fix of code review round 1 has used 2 of limits.fix-attempts, 2",
    );
    assert.equal(fixRoundRefusal(record, limits, 3), null);
  });

  it("counts neither the plan review's rounds nor the phases, and is not limited when the limit is left out", () => {
    const fresh = recordWith({
      rounds: { planReview: [{ round: 1, fixAttempts: 9 }], codeReview: [] },
      phases: [{ phase: 1, commit: null, fixAttempts: 9, humanCheck: null }],
    });
    assert.equal(fixRoundRefusal(fresh, limits, 1), null);
    assert.equal(fixRoundRefusal(record, NO_LIMITS, 1), null);
  });
});

describe("one more fix attempt of a phase", () => {
  const limits = { ...NO_LIMITS, fixAttempts: 2 };
  const record = recordWith({
    phases: [
      { phase: 1, commit: "a".repeat(40), fixAttempts: 2, humanCheck: null },
      { phase: 2, commit: null, fixAttempts: 1, humanCheck: null },
    ],
  });

  it("may start one below the limit and not at it", () => {
    assert.equal(fixAttemptRefusal(record, limits, 2), null);
    assert.equal(
      fixAttemptRefusal(
        recordWith({
          phases: [
            { phase: 2, commit: null, fixAttempts: 2, humanCheck: null },
          ],
        }),
        limits,
        2,
      ),
      "phase 2 has used 2 of limits.fix-attempts, 2",
    );
  });

  it("counts each phase on its own, from 0 for a phase the record does not hold yet", () => {
    assert.notEqual(fixAttemptRefusal(record, limits, 1), null);
    assert.equal(fixAttemptRefusal(record, limits, 3), null);
  });

  it("does not count the fix attempts of a review round against a phase", () => {
    const reviewed = recordWith({
      rounds: {
        planReview: [],
        codeReview: [{ round: 1, fixAttempts: 2 }],
      },
      phases: [{ phase: 1, commit: null, fixAttempts: 1, humanCheck: null }],
    });
    assert.equal(fixAttemptRefusal(reviewed, limits, 1), null);
  });

  it("allows none at 0, and is not limited when limits.fix-attempts is left out", () => {
    assert.notEqual(
      fixAttemptRefusal(emptyRecord("1"), { ...NO_LIMITS, fixAttempts: 0 }, 1),
      null,
    );
    assert.equal(
      fixAttemptRefusal(
        recordWith({
          phases: [
            { phase: 1, commit: null, fixAttempts: 99, humanCheck: null },
          ],
        }),
        NO_LIMITS,
        1,
      ),
      null,
    );
  });
});

describe("the budget", () => {
  const limits = { ...NO_LIMITS, budgetUsd: 0.5 };
  const counters = (knownCostUsd: number, unknownCostAttempts = 0) => ({
    attempts: 3,
    knownCostUsd,
    unknownCostAttempts,
  });

  it("refuses at the budget and above it, and allows below it", () => {
    assert.equal(
      budgetRefusal(counters(0.5), limits),
      "the item's known cost, $0.5, is at or above limits.budget-usd, $0.5",
    );
    assert.notEqual(budgetRefusal(counters(0.75), limits), null);
    assert.equal(budgetRefusal(counters(0.4999), limits), null);
  });

  it("allows the first step of an item, whose known cost is 0", () => {
    assert.equal(budgetRefusal(emptyRecord("1").counters, limits), null);
  });

  it("sums the known costs only, and says how many attempts of unknown cost are not in them", () => {
    assert.equal(budgetRefusal(counters(0.25, 2), limits), null);
    assert.equal(
      budgetRefusal(counters(0.5, 1), limits),
      "the item's known cost, $0.5, is at or above limits.budget-usd, $0.5; 1 attempt of unknown cost is not in it",
    );
    assert.match(
      budgetRefusal(counters(0.5, 2), limits) ?? "",
      /; 2 attempts of unknown cost are not in it$/,
    );
  });

  it("is not limited when limits.budget-usd is left out", () => {
    assert.equal(budgetRefusal(counters(1e6, 3), NO_LIMITS), null);
  });
});

// The stand-in agent reports $0.0123 per attempt, so two attempts reach $0.0246.
function world(limits: string | null) {
  const setup =
    limits === null ? MAIN_SETUP : `${MAIN_SETUP}limits: ${limits}\n`;
  const r = makeRepos({ [SETUP_PATH]: setup });
  repos.push(r);
  const tracker = trackerWith();
  const host = new MemoryHost();
  let runs = 0;
  return {
    r,
    tracker,
    host,
    run: async (behaviour: Partial<StandInBehaviour> = {}) => {
      runs += 1;
      // A new plan each time: an unchanged one is stale.
      const agent = standInAgent(scratch, {
        artifact: "write",
        plan: completePlan(`# Plan ${runs}`),
        ...behaviour,
      });
      const result = await step(
        r.work,
        envWith(agent.bin),
        () => tracker,
        ["step", "plan", "1"],
        () => host,
      );
      return { ...result, agent };
    },
  };
}

function workingRecord(work: string): ExecutionRecord {
  return parseRecord(readFileSync(join(work, ITEM_DIR, RECORD_FILE), "utf8"));
}

/** Puts a new setup on origin's default branch, as a person would. */
function pushSetup(r: Repos, text: string): void {
  const other = mkdtempSync(join(r.root, "setup-change-"));
  git(r.root, "clone", "--quiet", r.origin, other);
  writeFile(join(other, SETUP_PATH), text);
  git(other, "commit", "--quiet", "-am", "Change the setup");
  git(other, "push", "--quiet", "origin", "HEAD:main");
}

/** Everything a refused step must leave as it was, outside the working tree's record. */
async function traces(w: ReturnType<typeof world>) {
  return JSON.stringify({
    journal: readFileSync(journalOf(w.r.work), "utf8"),
    branchOnOrigin: git(w.r.origin, "rev-parse", BRANCH),
    head: git(w.r.work, "rev-parse", "HEAD"),
    comments: w.tracker.comments("1"),
    links: w.tracker.links("1"),
    signals: (await w.tracker.read("1")).signals,
    pulls: w.host.pulls,
  });
}

describe("winch step: the budget before each step", () => {
  it("refuses a step whose item used up limits.budget-usd before the agent starts, and writes stopped into the working tree only", async () => {
    const w = world("{ budget-usd: 0.0246 }");
    for (let i = 0; i < 2; i += 1) {
      const ran = await w.run();
      assert.equal(ran.code, 0, ran.stderr);
    }
    const before = await traces(w);
    const recordBefore = workingRecord(w.r.work);
    assert.equal(recordBefore.counters.knownCostUsd, 0.0246);
    const onOriginBefore = onOrigin(w.r, `${ITEM_DIR}/${RECORD_FILE}`);

    const refused = await w.run();
    assert.equal(refused.code, 1);
    assert.equal(refused.stdout, "");
    assert.equal(
      refused.stderr,
      "winch step: refused to start plan for item 1: the item's known cost, $0.0246, is at or above limits.budget-usd, $0.0246\n",
    );
    assert.equal(existsSync(refused.agent.recordPath), false);
    assert.equal(journalLines(w.r.work).length, 4);
    assert.equal(await traces(w), before);
    assert.equal(onOrigin(w.r, `${ITEM_DIR}/${RECORD_FILE}`), onOriginBefore);
    assert.deepEqual(workingRecord(w.r.work), {
      ...recordBefore,
      stopped: { reason: "budget", step: "plan", round: null },
    });
    // The only change in the clone: nothing else is written, staged or committed.
    assert.equal(
      git(w.r.work, "status", "--porcelain", "--untracked-files=all"),
      `M ${ITEM_DIR}/${RECORD_FILE}`,
    );
  });

  it("starts the step one attempt below the budget", async () => {
    const w = world("{ budget-usd: 0.0247 }");
    for (let i = 0; i < 3; i += 1) {
      const ran = await w.run();
      assert.equal(ran.code, 0, ran.stderr);
    }
    assert.equal(workingRecord(w.r.work).counters.attempts, 3);
    assert.equal(workingRecord(w.r.work).stopped, null);
  });

  it("says that attempts of unknown cost are not in the known cost it compared", async () => {
    const w = world("{ budget-usd: 0.0123 }");
    const unknown = await w.run({ output: null });
    assert.equal(unknown.code, 0, unknown.stderr);
    const known = await w.run();
    assert.equal(known.code, 0, known.stderr);
    const refused = await w.run();
    assert.equal(refused.code, 1);
    assert.equal(
      refused.stderr,
      "winch step: refused to start plan for item 1: the item's known cost, $0.0123, is at or above limits.budget-usd, $0.0123; 1 attempt of unknown cost is not in it\n",
    );
    assert.equal(journalLines(w.r.work).length, 4);
  });

  it("checks again on each start: a stopped in the record refuses nothing once the setup raises the budget", async () => {
    const w = world("{ budget-usd: 0.0123 }");
    assert.equal((await w.run()).code, 0);
    assert.equal((await w.run()).code, 1);
    assert.equal((await w.run()).code, 1);
    assert.equal(journalLines(w.r.work).length, 2);
    pushSetup(w.r, `${MAIN_SETUP}limits: { budget-usd: 1 }\n`);
    const again = await w.run();
    assert.equal(again.code, 0, again.stderr);
    assert.equal(journalLines(w.r.work).length, 4);
    const record = workingRecord(w.r.work);
    assert.equal(record.counters.attempts, 2);
    // Clearing a stop is #37's; until then the record keeps it.
    assert.deepEqual(record.stopped, {
      reason: "budget",
      step: "plan",
      round: null,
    });
  });

  it("starts every step when limits.budget-usd is left out", async () => {
    const w = world("{ rounds: 3 }");
    for (let i = 0; i < 3; i += 1) {
      const ran = await w.run();
      assert.equal(ran.code, 0, ran.stderr);
    }
  });

  it("refuses a budget of 0 as a setup error, before the first step reads or writes a record", async () => {
    const w = world("{ budget-usd: 0 }");
    const refused = await w.run();
    assert.equal(refused.code, 1);
    assert.match(
      refused.stderr,
      /limits\.budget-usd must be a positive number/,
    );
    assert.equal(existsSync(refused.agent.recordPath), false);
    assert.equal(existsSync(journalOf(w.r.work)), false);
    assert.equal(existsSync(join(w.r.work, ITEM_DIR)), false);
  });

  it("is still refused, and says so, when the stop cannot be written into the record", async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root writes into a read-only directory");
      return;
    }
    const w = world("{ budget-usd: 0.0123 }");
    assert.equal((await w.run()).code, 0);
    const folder = join(w.r.work, ITEM_DIR);
    chmodSync(folder, 0o555);
    try {
      const refused = await w.run();
      assert.equal(refused.code, 1);
      assert.match(
        refused.stderr,
        /^winch step: refused to start plan for item 1: the item's known cost, \$0\.0123, is at or above limits\.budget-usd, \$0\.0123\nwinch step: the stop could not be written into \.winch\/items\/1-add-a-greeting\/execution-record\.json: .+\n$/,
      );
      assert.equal(existsSync(refused.agent.recordPath), false);
      assert.equal(journalLines(w.r.work).length, 2);
    } finally {
      chmodSync(folder, 0o755);
    }
    assert.equal(workingRecord(w.r.work).stopped, null);
  });
});
