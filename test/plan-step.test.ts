import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readJournal } from "../src/metrics.ts";
import {
  type ExecutionRecord,
  parseRecord,
  RECORD_FILE,
} from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import {
  type StandInBehaviour,
  type StandInRecord,
  standInAgent,
} from "./helpers/standin-agent.ts";
import {
  BRANCH,
  envWith,
  ITEM_DIR,
  journalOf,
  onOrigin,
  step,
  trackerWith,
} from "./helpers/step-run.ts";

// `winch step plan` with the completeness check and winch's ## Vision (#39). The item's
// description has a "Done when" field with two criteria and one link, so the requirements.md
// the take writes from it has C1, C2 and R1; the stand-in agent writes the plans.

const scratch = mkdtempSync(join(tmpdir(), "winch-plan-step-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const DESCRIPTION = `Say hello, as [the greeting guide](docs/greeting.md) says.

### Done when

- \`hello\` prints a greeting.
- \`hello --name Ann\` greets Ann.
`;

const COMPLETE = `# Plan

## End state

\`hello\` greets by name.

## Resources

- R1: the wording of the greeting

## Phase 1 — Greet

Intent: print a greeting.

- [C1] \`hello\` prints "Hello" — check: agent-command — run \`node hello.js\`

## Phase 2 — Names

Intent: greet by name.

- [C2] \`hello --name Ann\` prints "Hello, Ann" — check: agent-command — run \`node hello.js --name Ann\`
- the greeting reads well — check: human — a person reads it

## Open questions

none
`;

/** Each way a plan can be incomplete, with the plan and the line completeness.txt holds. */
const INCOMPLETE = [
  {
    what: "an unassigned criterion",
    plan: COMPLETE.replace("[C2] ", ""),
    line: "- C2 of requirements.md is assigned to no condition: name it as [C2] at the start of the condition that shows it.",
  },
  {
    what: "a resource without an entry",
    plan: COMPLETE.replace("- R1: the wording of the greeting\n", "none\n"),
    line: '- R1 of requirements.md has no entry in "## Resources": write "- R1: " and what the plan takes from it, or "nothing".',
  },
  {
    what: "a condition without check:",
    plan: COMPLETE.replace(" — check: human — a person reads it", ""),
    line: '- Phase 2: "the greeting reads well" has no "check: <kind> — <how>" with a kind of agent-command, agent-product, human.',
  },
];

const QUESTION = COMPLETE.replace(
  /none\n$/,
  "- Should the greeting be in English or in Polish? The owner decides.\n",
);

function stamped(plan: string, vision = "none in repo"): string {
  return `${plan.trimEnd()}\n\n## Vision\n\n${vision}\n`;
}

function world(files: Record<string, string> = {}, setup = MAIN_SETUP) {
  const r = makeRepos({ [SETUP_PATH]: setup, ...files });
  repos.push(r);
  const tracker = trackerWith(false, DESCRIPTION);
  const host = new MemoryHost();
  return {
    r,
    tracker,
    host,
    run: async (behaviour: StandInBehaviour) => {
      const agent = standInAgent(scratch, behaviour);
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

function inputs(seen: StandInRecord): Record<string, string> {
  return Object.fromEntries(
    Object.entries(seen.inputs ?? {}).map(([name, data]) => [
      name,
      Buffer.from(data, "base64").toString("utf8"),
    ]),
  );
}

function workingRecord(r: Repos): ExecutionRecord {
  return parseRecord(readFileSync(join(r.work, ITEM_DIR, RECORD_FILE), "utf8"));
}

function workingPlan(r: Repos): string {
  return readFileSync(join(r.work, ITEM_DIR, "plan.md"), "utf8");
}

function branchesOnOrigin(r: Repos): string {
  return git(r.origin, "for-each-ref", "--format=%(refname)", "refs/heads/");
}

/**
 * Someone else pushes an unrelated commit onto the item branch, which the take pushed: the next
 * run moves the working tree to it.
 */
function moveBranchOn(w: ReturnType<typeof world>): void {
  const other = mkdtempSync(join(w.r.root, "someone-else-"));
  git(w.r.root, "clone", "--quiet", "--branch", BRANCH, w.r.origin, other);
  writeFile(join(other, "unrelated.txt"), "the branch moved\n");
  git(other, "add", "--all");
  git(other, "commit", "--quiet", "-m", "Move the item branch on");
  git(other, "push", "--quiet", "origin", BRANCH);
}

/** Nothing of the attempt reached origin, the tracker or the host: only the take did. */
function assertNothingPublished(w: ReturnType<typeof world>): void {
  assert.equal(branchesOnOrigin(w.r), `refs/heads/main\nrefs/heads/${BRANCH}`);
  assert.equal(
    git(w.r.origin, "log", "-1", "--format=%s", BRANCH),
    "Take item 1",
  );
  assert.equal(
    git(w.r.work, "rev-parse", BRANCH),
    git(w.r.origin, "rev-parse", BRANCH),
  );
  assert.deepEqual(w.tracker.comments("1"), []);
  assert.deepEqual(w.host.pulls, []);
}

describe("winch step plan: an incomplete plan (#39)", () => {
  for (const { what, plan, line } of INCOMPLETE) {
    it(`does not commit a plan with ${what}, and the next attempt gets completeness.txt naming it`, async () => {
      const w = world();
      const one = await w.run({ artifact: "write", plan });
      assert.equal(one.code, 1, one.stderr);
      assert.match(one.stdout, /^Outcome: failed \(incomplete-plan\)$/m);
      assert.ok(one.stderr.includes(line), one.stderr);
      assertNothingPublished(w);
      const [ended] = readJournal(journalOf(w.r.work));
      assert.equal(ended?.outcome, "failed");
      assert.equal(ended?.failureCause, "incomplete-plan");
      // Counted in the working tree's record, which the next run reads; no stop.
      assert.equal(workingRecord(w.r).counters.attempts, 1);
      assert.equal(workingRecord(w.r).stopped, null);
      // The plan winch judged stays for the next attempt, with winch's ## Vision.
      assert.equal(workingPlan(w.r), stamped(plan));
      assert.equal(one.agent.record().inputs?.["completeness.txt"], undefined);

      const two = await w.run({ artifact: "write", plan: COMPLETE });
      assert.equal(two.code, 0, two.stderr);
      assert.equal(
        inputs(two.agent.record())["completeness.txt"],
        `plan.md is not complete. Missing:\n${line}\n`,
      );
      assert.ok(
        two.agent
          .record()
          .args.join(" ")
          .includes("(the result of the last plan's completeness check)"),
      );
      assert.equal(
        `${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`,
        stamped(COMPLETE),
      );
      assert.equal(
        parseRecord(`${onOrigin(w.r, `${ITEM_DIR}/${RECORD_FILE}`)}\n`).counters
          .attempts,
        2,
      );

      // The plan left now is complete: the next attempt gets no completeness.txt.
      const three = await w.run({
        artifact: "write",
        plan: COMPLETE.replace("# Plan", "# Plan 3"),
      });
      assert.equal(three.code, 0, three.stderr);
      assert.equal(inputs(three.agent.record())["completeness.txt"], undefined);
    });
  }

  it("does not commit a plan whose agent-command condition names a command outside the setup's checks, and the next attempt gets completeness.txt naming it", async () => {
    const plan = COMPLETE.replace(
      "run `node hello.js`\n",
      "run `git diff --stat`\n",
    );
    assert.notEqual(plan, COMPLETE);
    const line =
      "- Phase 1: the command `git diff --stat` is not one of the setup's checks (`npm run check:phase`); the agent of a phase may run only those, exactly as written.";
    const w = world({}, `${MAIN_SETUP}checks: [npm run check:phase]\n`);
    const one = await w.run({ artifact: "write", plan });
    assert.equal(one.code, 1, one.stderr);
    assert.match(one.stdout, /^Outcome: failed \(incomplete-plan\)$/m);
    assert.ok(one.stderr.includes(line), one.stderr);
    assertNothingPublished(w);
    assert.equal(workingRecord(w.r).counters.attempts, 1);
    assert.equal(workingPlan(w.r), stamped(plan));

    const two = await w.run({ artifact: "write", plan: COMPLETE });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(
      inputs(two.agent.record())["completeness.txt"],
      `plan.md is not complete. Missing:\n${line}\n`,
    );
  });

  it("does not commit a plan whose check: human condition a command decides, and the next attempt gets completeness.txt naming it", async () => {
    const how =
      "a person reads the sentence in `git diff origin/main -- docs/architecture.md` and decides it is accurate and sits where GitHub requests are described";
    const plan = COMPLETE.replace("a person reads it\n", `${how}\n`);
    assert.notEqual(plan, COMPLETE);
    const w = world({}, `${MAIN_SETUP}checks: [npm run check:phase]\n`);
    const one = await w.run({ artifact: "write", plan });
    assert.equal(one.code, 1, one.stderr);
    assert.match(one.stdout, /^Outcome: failed \(incomplete-plan\)$/m);
    assert.ok(
      one.stderr.includes(
        "the command `git diff origin/main -- docs/architecture.md`",
      ),
      one.stderr,
    );
    assertNothingPublished(w);
    assert.equal(workingRecord(w.r).counters.attempts, 1);
    assert.equal(workingPlan(w.r), stamped(plan));

    const two = await w.run({ artifact: "write", plan: COMPLETE });
    assert.equal(two.code, 0, two.stderr);
    assert.match(
      inputs(two.agent.record())["completeness.txt"] ?? "",
      /^plan\.md is not complete\. Missing:\n- Phase 2: .*its how names the command `git diff origin\/main -- docs\/architecture\.md`/,
    );
  });

  it("computes completeness.txt from the plan left in the item folder, not from the last attempt's verdict", async () => {
    const w = world();
    const one = await w.run({
      artifact: "write",
      plan: INCOMPLETE[0]?.plan ?? "",
    });
    assert.equal(one.code, 1, one.stderr);
    // A person completes the plan in the working tree between the two runs.
    writeFile(join(w.r.work, ITEM_DIR, "plan.md"), COMPLETE);
    const two = await w.run({
      artifact: "write",
      plan: COMPLETE.replace("# Plan", "# Plan 2"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(inputs(two.agent.record())["completeness.txt"], undefined);
  });

  it("carries the plan it kept across a move of the working tree, and drops it when the branch's plan changed", async () => {
    const w = world();
    const plan = INCOMPLETE[0]?.plan ?? "";
    assert.equal((await w.run({ artifact: "write", plan })).code, 1);
    moveBranchOn(w);
    const two = await w.run({ artifact: "none" });
    assert.equal(two.code, 1, two.stderr);
    // Carried: the agent left it as it was, which is stale, and it was handed over.
    assert.match(two.stdout, /^Outcome: failed \(stale-artifact\)$/m);
    assert.equal(
      inputs(two.agent.record())["completeness.txt"],
      `plan.md is not complete. Missing:\n${INCOMPLETE[0]?.line}\n`,
    );
    assert.equal(workingRecord(w.r).counters.attempts, 2);

    // The stale attempt pushed the branch with winch's own files only. Another clone then
    // publishes a plan of its own on it.
    const third = mkdtempSync(join(w.r.root, "third-"));
    git(w.r.root, "clone", "--quiet", "--branch", BRANCH, w.r.origin, third);
    writeFile(join(third, ITEM_DIR, "plan.md"), COMPLETE);
    git(third, "add", "--all");
    git(third, "commit", "--quiet", "-m", "A plan from elsewhere");
    git(third, "push", "--quiet", "origin", BRANCH);
    const three = await w.run({ artifact: "none" });
    assert.match(
      three.stderr,
      /the plan\.md left in the working tree was not carried onto winch\/1-add-a-greeting: the branch's \.winch\/items\/1-add-a-greeting\/plan\.md changed since/,
    );
    assert.equal(workingPlan(w.r), COMPLETE);
  });

  it("carries only the plan of the item's own folder, and leaves a plan of another folder where it was", async () => {
    const w = world();
    const plan = INCOMPLETE[0]?.plan ?? "";
    assert.equal((await w.run({ artifact: "write", plan })).code, 1);
    // Another folder of the same item, which sorts before the item's own.
    const stray = ".winch/items/1-a/plan.md";
    writeFile(join(w.r.work, stray), "# Someone's draft\n");
    moveBranchOn(w);
    const two = await w.run({ artifact: "none" });
    assert.match(two.stdout, /^Outcome: failed \(stale-artifact\)$/m);
    assert.equal(
      inputs(two.agent.record())["completeness.txt"],
      `plan.md is not complete. Missing:\n${INCOMPLETE[0]?.line}\n`,
    );
    assert.equal(
      readFileSync(join(w.r.work, stray), "utf8"),
      "# Someone's draft\n",
    );
    assert.match(
      two.stderr,
      /\.winch\/items\/1-a\/plan\.md is not the plan\.md of \.winch\/items\/1-add-a-greeting\/plan\.md; it was left where it was/,
    );
  });
});

describe("winch step plan: an open question (#39)", () => {
  it("stops the step: exit 1, the question on stderr, stopped in the record in the working tree, nothing published", async () => {
    const w = world();
    const result = await w.run({ artifact: "write", plan: QUESTION });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: blocked \(open-question\)$/m);
    assert.ok(
      result.stderr.includes(
        "plan.md has open questions, which a person must answer:\n- Should the greeting be in English or in Polish? The owner decides.\n",
      ),
      result.stderr,
    );
    const record = workingRecord(w.r);
    assert.deepEqual(record.stopped, {
      reason: "open-question",
      step: "plan",
      round: null,
    });
    assert.equal(record.counters.attempts, 1);
    assertNothingPublished(w);
    assert.equal(readJournal(journalOf(w.r.work))[0]?.outcome, "blocked");
    // The plan with the question stays in the working tree for a person to read.
    assert.equal(workingPlan(w.r), stamped(QUESTION));
  });
});

describe("winch step plan: a condition a person checks (#39)", () => {
  it("commits a complete plan with check: human and names the condition on stderr", async () => {
    const w = world();
    const result = await w.run({ artifact: "write", plan: COMPLETE });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Outcome: completed$/m);
    assert.equal(
      result.stderr,
      "winch step: a person checks this condition, so the run will stop once that phase is committed: phase 2: the greeting reads well\n",
    );
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`,
      stamped(COMPLETE),
    );
    assert.deepEqual(w.host.pulls, []);
  });
});

describe("winch step plan: ## Vision is winch's (#39)", () => {
  it("holds none in repo when the default branch has no vision file, whatever the agent wrote there or the item branch holds", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      plan: `${COMPLETE}\n## Vision\n\nI read docs/vision.md and liked it.\n`,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`,
      stamped(COMPLETE),
    );
    assert.equal(workingPlan(w.r), stamped(COMPLETE));
  });

  it("holds the path of the vision file the plan was given, also one paths.vision names", async () => {
    const w = world({ "docs/vision.md": "# Vision\n" });
    assert.equal((await w.run({ artifact: "write", plan: COMPLETE })).code, 0);
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`,
      stamped(COMPLETE, "docs/vision.md"),
    );
    const named = world(
      { "docs/vision.md": "# Not this one\n", "product/why.md": "# Vision\n" },
      `${MAIN_SETUP}paths:\n  vision: product/why.md\n`,
    );
    const result = await named.run({ artifact: "write", plan: COMPLETE });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      `${onOrigin(named.r, `${ITEM_DIR}/plan.md`)}\n`,
      stamped(COMPLETE, "product/why.md"),
    );
  });

  it("judges what the agent wrote for staleness, not winch's stamp", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write", plan: COMPLETE })).code, 0);
    // A vision file appears on main: the stamp would change, the agent's plan does not.
    const other = mkdtempSync(join(w.r.root, "vision-"));
    git(w.r.root, "clone", "--quiet", w.r.origin, other);
    writeFile(join(other, "docs/vision.md"), "# Vision\n");
    git(other, "add", "--all");
    git(other, "commit", "--quiet", "-m", "Add a vision");
    git(other, "push", "--quiet", "origin", "HEAD:main");
    for (const behaviour of [
      { artifact: "none" },
      { artifact: "write", plan: COMPLETE },
      { artifact: "write", plan: stamped(COMPLETE, "something else") },
    ] as StandInBehaviour[]) {
      const again = await w.run(behaviour);
      assert.equal(again.code, 1, again.stderr);
      assert.match(again.stdout, /^Outcome: failed \(stale-artifact\)$/m);
    }
    const changed = await w.run({
      artifact: "write",
      plan: COMPLETE.replace("# Plan", "# Plan, changed"),
    });
    assert.equal(changed.code, 0, changed.stderr);
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`,
      stamped(COMPLETE.replace("# Plan", "# Plan, changed"), "docs/vision.md"),
    );
  });

  it("publishes a plan whose publishing was pending with the stamp of the attempt that wrote it", async () => {
    const w = world();
    // The take is pushed with a first attempt that writes nothing.
    assert.equal((await w.run({ artifact: "none" })).code, 1);
    // The push fails: the plan is committed, its publishing is pending.
    git(
      w.r.work,
      "config",
      "remote.origin.pushurl",
      join(w.r.work, "nowhere.git"),
    );
    const one = await w.run({ artifact: "write", plan: COMPLETE });
    assert.match(one.stdout, /^Outcome: failed \(publish-failed\)$/m);
    git(w.r.work, "config", "--unset", "remote.origin.pushurl");
    // A vision file appears on main after that attempt; the next agent writes nothing.
    const other = mkdtempSync(join(w.r.root, "vision-"));
    git(w.r.root, "clone", "--quiet", w.r.origin, other);
    writeFile(join(other, "docs/vision.md"), "# Vision\n");
    git(other, "add", "--all");
    git(other, "commit", "--quiet", "-m", "Add a vision");
    git(other, "push", "--quiet", "origin", "HEAD:main");
    const two = await w.run({ artifact: "none" });
    assert.equal(two.code, 0, two.stderr);
    assert.match(two.stdout, /^Outcome: completed$/m);
    // The plan was given no vision; the vision file now on main is not its stamp.
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`,
      stamped(COMPLETE),
    );
    assert.equal(workingPlan(w.r), stamped(COMPLETE));
  });

  it("refuses a plan that is not UTF-8, which it cannot rewrite", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      planBytes: Buffer.concat([Buffer.from(COMPLETE), Buffer.from([0xff])]),
    });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(wrong-artifact\)$/m);
    assert.match(result.stderr, /plan\.md is not UTF-8 text/);
  });
});
