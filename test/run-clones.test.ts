import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { TOKEN_END_VARIABLE } from "../src/github/token.ts";
import { run } from "../src/main.ts";
import type { ExecutionRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { STEPS, type StepDefinition } from "../src/steps.ts";
import { makeRepos, type Repos } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RunAgent,
  runAgent,
  STAND_IN_ACTIONS,
  STAND_IN_STEPS,
  type Turn,
} from "./helpers/run-agent.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import {
  cloneBranch,
  envWith,
  ITEM_DIR,
  onOrigin,
  trackerWith,
} from "./helpers/step-run.ts";

// A run that is started again in another clone of origin (#162): what the record holds is what the
// next start knows. `winch run` in process, stand-in agents, no model and no network.

const scratch = mkdtempSync(join(tmpdir(), "winch-run-clones-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
});

const RECORD = `${ITEM_DIR}/execution-record.json`;
const START = Date.parse("2026-12-14T08:00:00Z");

/** The time `minutes` after the start, as the variable holds it. */
function time(minutes: number): string {
  return new Date(START + minutes * 60_000).toISOString().replace(".000Z", "Z");
}

/** A `plan-review` that never writes a valid review. */
const TURNS: Record<string, Turn[]> = {
  plan: [{ phases: 1 }],
  "plan-review": [{ review: "this is no review" }],
};

function world() {
  const r = makeRepos({
    [SETUP_PATH]: `${MAIN_SETUP}checks: ["true"]\nlimits: { rounds: 3, fix-attempts: 1 }\n`,
  });
  repos.push(r);
  return { r, tracker: trackerWith(), host: new MemoryHost() };
}
type World = ReturnType<typeof world>;

interface Start {
  work?: string;
  /** The end of the token, in minutes after the start; none without it. */
  end?: number;
  /** The minutes the run's clock shows once the agent was started for `plan-review`. */
  after?: number;
  /** The agent's script; a `plan-review` that never writes a valid review by default. */
  turns?: Record<string, Turn[]>;
  /** The registered steps, with stand-ins only for those after the phases. */
  real?: boolean;
}

/** `winch run 1` in process; the plan-review attempts are those this start made. */
async function start(w: World, options: Start = {}) {
  const agent: RunAgent = runAgent(scratch, options.turns ?? TURNS);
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
      cwd: options.work ?? w.r.work,
      env: envWith(agent.bin, {
        ...(options.end === undefined
          ? {}
          : { [TOKEN_END_VARIABLE]: time(options.end) }),
      }),
      now: () =>
        new Date(
          START +
            (agent.seen().some(({ step }) => step === "plan-review")
              ? (options.after ?? 0)
              : 0) *
              60_000,
        ),
      tracker: () => w.tracker,
      host: () => w.host,
      steps: options.real
        ? {
            ...STEPS,
            review: STAND_IN_STEPS.review as StepDefinition,
            fix: STAND_IN_STEPS.fix as StepDefinition,
          }
        : STAND_IN_STEPS,
      actions: STAND_IN_ACTIONS,
    },
  );
  const reviews = agent.seen().filter(({ step }) => step === "plan-review");
  const phases = agent
    .seen()
    .filter(({ step }) => step === "phase")
    .map(({ phase }) => phase);
  return { code, stdout, stderr, reviews: reviews.length, phases };
}

function record(w: World): ExecutionRecord {
  return JSON.parse(onOrigin(w.r, RECORD));
}

const REVIEW_ONCE = [
  { station: "plan-review", phase: null, round: 1, back: null, again: 1 },
];

describe("the counts of plan, plan-review and review in the record (#162)", () => {
  it("keeps the count over a stop for the token, into a fresh clone", async () => {
    const w = world();
    const first = await start(w, { end: 60, after: 30 });
    assert.equal(first.code, 3, first.stderr);
    assert.equal(first.reviews, 1);
    assert.match(
      first.stderr,
      /plan-review \(round 1\) is attempted again \(1 of 1\)/,
    );
    assert.equal(record(w).stopped?.reason, "token-end");
    assert.deepEqual(record(w).attempts, REVIEW_ONCE);

    const second = await start(w, { work: cloneBranch(w.r) });
    assert.equal(second.code, 1, second.stderr);
    assert.equal(second.reviews, 1, "the one attempt that was left");
    assert.match(
      second.stderr,
      /plan-review \(round 1\) failed after 1 more attempt/,
    );
    assert.equal(record(w).stopped?.reason, "invalid-review");
  });

  it("grants new attempts after a stop that is not the token's", async () => {
    const w = world();
    const first = await start(w);
    assert.equal(first.code, 1, first.stderr);
    assert.equal(first.reviews, 2, "one plus one again");
    assert.equal(record(w).stopped?.reason, "invalid-review");
    assert.deepEqual(record(w).attempts, REVIEW_ONCE);

    const second = await start(w);
    assert.equal(second.code, 1, second.stderr);
    assert.equal(second.reviews, 2, "one plus one again, from a new count");
    assert.match(second.stderr, /failed after 1 more attempt/);
  });

  it("clears the counts before the token's end, which keeps nothing of the stop before", async () => {
    const w = world();
    const first = await start(w);
    assert.equal(record(w).stopped?.reason, "invalid-review", first.stderr);

    const short = await start(w, { end: 30 });
    // A start that finished no station exits 1: a fresh token would not help it.
    assert.equal(short.code, 1, short.stderr);
    assert.match(short.stderr, /This start finished no station/);
    assert.equal(short.reviews, 0, "no station started");
    assert.equal(record(w).stopped?.reason, "token-end");
    assert.deepEqual(record(w).attempts, []);

    const third = await start(w, { work: cloneBranch(w.r) });
    assert.equal(third.code, 1, third.stderr);
    assert.equal(third.reviews, 2, "one plus one again");
  });
});

/** Two phases, the first with a condition a person checks. */
const HUMAN: Record<string, Turn[]> = {
  plan: [{ phases: 2, human: 1 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
  review: [{ verdict: "approve" }],
};

/** Whether the item carries `needs-human`. */
async function needsHuman(w: World): Promise<boolean> {
  return (await w.tracker.read("1")).signals.includes("needs-human");
}

/** Whether origin holds the commit of phase 1, which adds the phase's file. */
function phaseOneOnOrigin(w: World): boolean {
  try {
    return onOrigin(w.r, `${ITEM_DIR}/phases/1.md`) !== "";
  } catch {
    return false;
  }
}

/** How many event comments on the item ask a person about the condition of phase 1. */
function questions(w: World): number {
  return w.tracker
    .comments("1")
    .filter(({ body }) => JSON.stringify(body).includes("part 1 reads well"))
    .length;
}

/** Right after phase 1 is recorded as done on origin, `during` runs at the next read of the item. */
function afterPhaseOne(w: World, during: () => void): void {
  const read = w.tracker.read.bind(w.tracker);
  let fired = false;
  w.tracker.read = async (ref) => {
    let recorded = false;
    try {
      recorded = record(w).phases.some(
        ({ humanCheck }) => humanCheck === "due",
      );
    } catch {
      // Nothing on origin yet.
    }
    if (!fired && recorded) {
      fired = true;
      during();
    }
    return read(ref);
  };
}

describe("the human check from the record (#162)", () => {
  it("stops for it in a fresh clone when the read after the phase failed, and goes on after that", async () => {
    const w = world();
    afterPhaseOne(w, () => {
      throw new Error("the read failed on purpose");
    });
    const first = await start(w, { real: true, turns: HUMAN });
    assert.notEqual(first.code, 0, first.stderr);
    assert.deepEqual(first.phases, ["1"], "phase 2 did not start");
    assert.equal(record(w).phases[0]?.humanCheck, "due");
    assert.equal(record(w).stopped, null);

    const second = await start(w, {
      real: true,
      turns: HUMAN,
      work: cloneBranch(w.r),
    });
    assert.equal(second.code, 1, second.stderr);
    assert.deepEqual(second.phases, [], "no phase before the check");
    assert.equal(record(w).stopped?.reason, "human-check");
    assert.equal(record(w).phases[0]?.humanCheck, "asked");
    assert.equal(await needsHuman(w), true);

    const third = await start(w, {
      real: true,
      turns: HUMAN,
      work: cloneBranch(w.r),
    });
    assert.deepEqual(third.phases, ["2"], second.stderr);
    assert.equal(record(w).phases[0]?.humanCheck, "asked");
  });

  it("stops for it again when origin refused the push of the stop", async () => {
    const w = world();
    const refuse = join(scratch, `refuse-${Date.now()}`);
    const hook = join(w.r.origin, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\n[ -e "${refuse}" ] && exit 1\nexit 0\n`);
    chmodSync(hook, 0o755);
    afterPhaseOne(w, () => writeFileSync(refuse, ""));
    const first = await start(w, { real: true, turns: HUMAN });
    assert.notEqual(first.code, 0, first.stderr);
    assert.deepEqual(first.phases, ["1"]);
    assert.equal(record(w).phases[0]?.humanCheck, "due");
    assert.equal(record(w).stopped, null, "the stop did not reach origin");

    rmSync(refuse);
    const second = await start(w, {
      real: true,
      turns: HUMAN,
      work: cloneBranch(w.r),
    });
    assert.equal(second.code, 1, second.stderr);
    assert.deepEqual(second.phases, [], "phase 2 did not run");
    assert.equal(record(w).stopped?.reason, "human-check");
  });

  it("stops for it in a fresh clone when the first read after the phase's commit failed", async () => {
    const w = world();
    const read = w.tracker.read.bind(w.tracker);
    let failed = false;
    w.tracker.read = async (ref) => {
      if (!failed && phaseOneOnOrigin(w)) {
        failed = true;
        throw new Error("the read failed on purpose");
      }
      return read(ref);
    };
    const first = await start(w, { real: true, turns: HUMAN });
    assert.equal(first.code, 1, first.stderr);
    assert.equal(failed, true);
    assert.deepEqual(first.phases, ["1"]);
    assert.ok(record(w).phases[0]?.commit, "origin holds phase 1 as done");

    const second = await start(w, {
      real: true,
      turns: HUMAN,
      work: cloneBranch(w.r),
    });
    assert.deepEqual(second.phases, [], "phase 2 did not run");
    assert.equal(second.code, 1, second.stderr);
    assert.equal(record(w).stopped?.reason, "human-check");
    assert.equal(await needsHuman(w), true);
  });

  it("stops for it in a fresh clone when origin refused the first push after the phase's commit", async () => {
    const w = world();
    // Refuses one push: the first onto a commit whose record names phase 1's commit.
    const refused = join(scratch, `refused-${Date.now()}`);
    const hook = join(w.r.origin, "hooks", "pre-receive");
    writeFileSync(
      hook,
      `#!/bin/sh
while read old new ref; do
  if [ ! -e "${refused}" ] && git show "$old:${RECORD}" 2>/dev/null | tr -d ' \\n' | grep -Eq '"phase":1,"commit":"'; then
    : > "${refused}"
    exit 1
  fi
done
exit 0
`,
    );
    chmodSync(hook, 0o755);
    const first = await start(w, { real: true, turns: HUMAN });
    assert.equal(first.code, 1, first.stderr);
    assert.match(first.stderr, /cannot push winch\/1-add-a-greeting to origin/);
    assert.deepEqual(first.phases, ["1"]);
    assert.ok(record(w).phases[0]?.commit, "origin holds phase 1 as done");
    assert.equal(record(w).stopped, null, "the stop did not reach origin");

    // Whatever the first start told the person, the fresh clone has to tell again.
    await w.tracker.clearSignal("1", "needs-human");
    const before = questions(w);
    const second = await start(w, {
      real: true,
      turns: HUMAN,
      work: cloneBranch(w.r),
    });
    assert.deepEqual(second.phases, [], "phase 2 did not run");
    assert.equal(second.code, 1, second.stderr);
    assert.equal(record(w).stopped?.reason, "human-check");
    assert.equal(questions(w), before + 1, "the stop's event comment");
    assert.equal(await needsHuman(w), true);
  });
});
