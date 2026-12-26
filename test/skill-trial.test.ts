import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseTrialArgs,
  readingProofs,
  runTrials,
  type TrialOptions,
} from "../scripts/skill-trial.ts";
import { criteriaOf, descriptionFields, linksOf } from "../src/fields.ts";
import { defaultLaunchers } from "../src/launch/adapters.ts";
import { requirementsText } from "../src/take.ts";
import { testHome, writeFile } from "./helpers/git-repo.ts";
import {
  completePlan,
  type StandInBehaviour,
  standInAgent,
} from "./helpers/standin-agent.ts";

// The trial script calls a real model and no test runs it; these tests cover its arguments and
// its counting through its functions, with the stand-in agent ahead of `claude` on PATH.

const scratch = mkdtempSync(join(tmpdir(), "winch-trial-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("the arguments of scripts/skill-trial.ts", () => {
  it("takes the skill, the runs and the model, and an effort and --keep", () => {
    assert.deepEqual(
      parseTrialArgs([
        "winch-plan",
        "--runs",
        "3",
        "--model",
        "claude-sonnet-5-5",
      ]),
      {
        skill: "winch-plan",
        runs: 3,
        model: "claude-sonnet-5-5",
        effort: null,
        keep: false,
      },
    );
    assert.deepEqual(
      parseTrialArgs([
        "--model",
        "m",
        "--effort",
        "high",
        "--keep",
        "--runs",
        "1",
        "s",
      ]),
      { skill: "s", runs: 1, model: "m", effort: "high", keep: true },
    );
  });

  it("returns fixture only when --fixture is given, and refuses a missing or repeated value", () => {
    const base = ["winch-plan", "--runs", "1", "--model", "m"];
    assert.equal("fixture" in (parseTrialArgs(base) as object), false);
    assert.deepEqual(parseTrialArgs([...base, "--fixture", "a-small"]), {
      skill: "winch-plan",
      runs: 1,
      model: "m",
      effort: null,
      keep: false,
      fixture: "a-small",
    });
    for (const [args, error] of [
      [[...base, "--fixture"], "--fixture needs a value"],
      [[...base, "--fixture", "--keep"], "--fixture needs a value"],
      [
        [...base, "--fixture", "a", "--fixture", "b"],
        "--fixture is given twice",
      ],
      [[...base, "--fixture=a"], "unknown option --fixture=a"],
    ] as const) {
      assert.deepEqual(parseTrialArgs(args), { error }, args.join(" "));
    }
  });

  it("has no default model and refuses what it does not know", () => {
    for (const [args, error] of [
      [["winch-plan", "--runs", "3"], /--model is required/],
      [["winch-plan", "--model", "m"], /--runs is required/],
      [["--runs", "3", "--model", "m"], /no skill named/],
      [["winch-plan", "--runs", "0", "--model", "m"], /whole number from 1/],
      [["winch-plan", "--runs", "--model", "m"], /--runs needs a value/],
      [
        ["winch-plan", "--runs", "1", "--model", "m", "--fast"],
        /unknown option/,
      ],
      [["a", "b", "--runs", "1", "--model", "m"], /unexpected argument b/],
    ] as const) {
      const parsed = parseTrialArgs(args);
      assert.ok("error" in parsed, args.join(" "));
      assert.match(parsed.error, error);
    }
  });
});

describe("the runs of scripts/skill-trial.ts", () => {
  const fixtures = mkdtempSync(join(scratch, "fixtures-"));
  writeFile(
    join(fixtures, "a-small/requirements.md"),
    "# Add a greeting\n\n- Item: 7\n- Description revision: x\n\n## Criteria\n\n- C1: it says hello.\n\n## Description\n\n> Say hello.\n",
  );
  writeFile(join(fixtures, "a-small/repo/hello.txt"), "hello\n");
  writeFile(
    join(fixtures, "b-criteria/setup-keys.yaml"),
    "checks: [npm test]\n",
  );
  writeFile(
    join(fixtures, "b-criteria/requirements.md"),
    "# Greet\n\n- Item: 8\n- Description revision: y\n\n## Criteria\n\n- C1: it greets.\n- C2: it greets twice.\n\n## Description\n\n> Greet.\n",
  );

  const options: TrialOptions = {
    skill: "winch-plan",
    runs: 2,
    model: "claude-sonnet-5-5",
    effort: null,
    keep: false,
  };

  async function trial(behaviour: StandInBehaviour) {
    const agent = standInAgent(scratch, behaviour);
    let stdout = "";
    const results = await runTrials(
      options,
      {
        fixturesDir: fixtures,
        env: {
          PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
          HOME: testHome,
        },
      },
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stdout += text;
        },
      },
    );
    return { results, stdout, agent };
  }

  it("counts each result per fixture with the checks winch step uses", async () => {
    const { results, stdout, agent } = await trial({ artifact: "write" });
    // The plan names [C1] only, so the fixture with a second criterion is incomplete.
    assert.deepEqual(Object.fromEntries(results), {
      "a-small": ["complete", "complete"],
      "b-criteria": ["incomplete", "incomplete"],
    });
    assert.match(
      stdout,
      /\nskill winch-plan, model claude-sonnet-5-5, 2 run\(s\) per fixture:\na-small: 2\/2 complete\nb-criteria: 2\/2 incomplete\n$/,
    );
    assert.match(
      stdout,
      /^b-criteria run 1\/2: incomplete \(\d+ s, \$0\.0123\)\n {4}plan\.md is not complete\. Missing:\n {4}- C2 of requirements\.md/m,
    );
    // The agent was started as winch step starts it, on the fixture's repository.
    const seen = agent.record();
    assert.ok(seen.args.includes("--restricted"));
    assert.ok(seen.args.includes("--model"));
    assert.equal(seen.env.WINCH_STEP, "plan");
    assert.equal(seen.env.WINCH_ITEM, "8");
    assert.match(
      seen.env.WINCH_ITEM_DIR ?? "",
      /\.winch\/items\/8-b-criteria$/,
    );
    assert.match(seen.requirements, /- C1: it greets\./);
    assert.deepEqual(Object.keys(seen.inputs ?? {}), ["setup.yaml"]);
    // The fixture's setup-keys.yaml follows the trial's profile in the agent's setup.yaml.
    assert.match(
      Buffer.from(seen.inputs?.["setup.yaml"] ?? "", "base64").toString(),
      /\ndefault: \{ local: trial \}\nchecks: \[npm test\]\n$/,
    );
    // Nothing is left behind.
    assert.equal(existsSync(seen.cwd), false);
    assert.equal(existsSync(seen.env.WINCH_INPUT_DIR ?? ""), false);
    assert.equal(existsSync(seen.env.WINCH_SKILL_FILE ?? ""), false);
  });

  it("gives the agent of a plan trial the tools winch step gives plan, though the fixture's setup lists a check (review of #57, finding 3)", async () => {
    const { agent, stdout } = await trial({ artifact: "write" });
    const args = agent.record().args;
    const value = (flag: string) =>
      args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));
    // The last run is of b-criteria, whose setup lists `npm test`.
    assert.match(
      Buffer.from(
        agent.record().inputs?.["setup.yaml"] ?? "",
        "base64",
      ).toString(),
      /\nchecks: \[npm test\]\n$/,
    );
    assert.deepEqual(value("--tools"), ["Read,Glob,Grep,Edit,Write"]);
    assert.deepEqual(value("--allowedTools"), []);
    assert.ok(!args.some((arg) => arg.includes("Bash")));
    assert.doesNotMatch(stdout, /cannot run the check/);
  });

  it("runs only the named fixture with --fixture, and all without it", async () => {
    const run = async (fixture?: string) => {
      const agent = standInAgent(scratch, { artifact: "write" });
      let stdout = "";
      const results = await runTrials(
        fixture === undefined ? options : { ...options, fixture },
        {
          fixturesDir: fixtures,
          env: {
            PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
            HOME: testHome,
          },
        },
        {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stdout += text;
          },
        },
      );
      return { results, stdout };
    };
    const one = await run("b-criteria");
    assert.deepEqual(Object.fromEntries(one.results), {
      "b-criteria": ["incomplete", "incomplete"],
    });
    assert.match(
      one.stdout,
      /\nskill winch-plan, model claude-sonnet-5-5, 2 run\(s\) per fixture:\nb-criteria: 2\/2 incomplete\n$/,
    );
    assert.doesNotMatch(one.stdout, /a-small/);
    const all = await run();
    assert.deepEqual([...all.results.keys()], ["a-small", "b-criteria"]);
  });

  it("refuses an unknown --fixture before any agent starts", async () => {
    for (const name of ["nope", "../x", "a-small/repo", "A-SMALL"]) {
      const agent = standInAgent(scratch, { artifact: "write" });
      await assert.rejects(
        runTrials(
          { ...options, fixture: name },
          {
            fixturesDir: fixtures,
            env: {
              PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
              HOME: testHome,
            },
          },
          { stdout: () => {}, stderr: () => {} },
        ),
        {
          message: `--fixture: winch-plan has no fixture ${name}; it has a-small, b-criteria`,
        },
      );
      assert.equal(existsSync(agent.recordPath), false, name);
    }
    const empty = mkdtempSync(join(scratch, "empty-"));
    await assert.rejects(
      runTrials(
        { ...options, fixture: "x" },
        { fixturesDir: empty, env: {} },
        { stdout: () => {}, stderr: () => {} },
      ),
      /holds no fixture/,
    );
  });

  it("counts an open question, and a failure by its cause", async () => {
    const question = await trial({
      artifact: "write",
      plan: completePlan().replace(/none\n$/, "- Which language?\n"),
    });
    assert.match(question.stdout, /a-small: 2\/2 open-question\n/);
    const failed = await trial({ artifact: "write", exitCode: 3 });
    assert.match(failed.stdout, /a-small: 2\/2 agent-exit\n/);
    assert.match(failed.stdout, /b-criteria: 2\/2 agent-exit\n$/);
  });
});

describe("the runs of scripts/skill-trial.ts for the plan review (#40)", () => {
  const fixtures = mkdtempSync(join(scratch, "review-fixtures-"));
  const plan = completePlan();
  writeFile(
    join(fixtures, "a-plan/requirements.md"),
    "# Add a greeting\n\n- Item: 9\n- Description revision: z\n\n## Criteria\n\n- C1: it says hello.\n\n## Description\n\n> Say hello.\n",
  );
  writeFile(join(fixtures, "a-plan/plan.md"), plan);
  writeFile(join(fixtures, "a-plan/repo/hello.txt"), "hello\n");

  async function reviewTrial(review: string) {
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "plan-review.md",
      plan: review,
    });
    let stdout = "";
    const results = await runTrials(
      {
        skill: "winch-plan-review",
        runs: 1,
        model: "claude-sonnet-5-5",
        effort: null,
        keep: false,
      },
      {
        fixturesDir: fixtures,
        env: {
          PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
          HOME: testHome,
        },
      },
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stdout += text;
        },
      },
    );
    return { results, stdout, agent };
  }

  it("puts the item files of the fixture beside requirements.md, in round 1, and counts the verdict", async () => {
    const { results, stdout, agent } = await reviewTrial(
      "# Plan review\n\nVerdict: approve\n\n## Findings\n\nnone\n",
    );
    assert.deepEqual(Object.fromEntries(results), { "a-plan": ["approve"] });
    assert.match(stdout, /a-plan: 1\/1 approve\n$/);
    const seen = agent.record();
    assert.equal(seen.env.WINCH_STEP, "plan-review");
    assert.ok(seen.args.some((arg) => arg.includes("Review round: 1")));
    // The fixture's repository has no docs/lessons.md, so setup.yaml is the one input.
    assert.deepEqual(Object.keys(seen.inputs ?? {}), ["setup.yaml"]);
  });

  it("counts a review winch cannot count by its cause, with what the check found", async () => {
    const { results, stdout } = await reviewTrial(
      "# Plan review\n\nVerdict: request-changes\n\n## Findings\n\nnone\n",
    );
    assert.deepEqual(Object.fromEntries(results), {
      "a-plan": ["invalid-review"],
    });
    assert.match(
      stdout,
      /plan-review\.md is not a review winch can count:\n {4}- /,
    );
  });
});

describe("the runs of scripts/skill-trial.ts for a plan written again (#40)", () => {
  it("runs winch-plan in the round of the review the fixture holds, with plan-review.md in the item folder", async () => {
    const fixtures = mkdtempSync(join(scratch, "again-fixtures-"));
    writeFile(
      join(fixtures, "c-again/requirements.md"),
      "# Add a greeting\n\n- Item: 10\n- Description revision: w\n\n## Criteria\n\n- C1: it says hello.\n\n## Description\n\n> Say hello.\n",
    );
    writeFile(join(fixtures, "c-again/plan.md"), completePlan());
    writeFile(
      join(fixtures, "c-again/plan-review.md"),
      `---\nplan-sha256: ${"a".repeat(64)}\nround: 2\nprofile: "trial"\n---\n# R\n`,
    );
    const agent = standInAgent(scratch, {
      artifact: "write",
      plan: completePlan("# Plan, written again"),
    });
    let stdout = "";
    const results = await runTrials(
      {
        skill: "winch-plan",
        runs: 1,
        model: "claude-sonnet-5-5",
        effort: null,
        keep: false,
      },
      {
        fixturesDir: fixtures,
        env: {
          PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
          HOME: testHome,
        },
      },
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stdout += text;
        },
      },
    );
    assert.deepEqual(
      Object.fromEntries(results),
      { "c-again": ["complete"] },
      stdout,
    );
    assert.ok(
      agent.record().args.some((arg) => arg.includes("Review round: 2")),
    );
  });
});

describe("the runs of scripts/skill-trial.ts for a phase (#43)", () => {
  const fixtures = mkdtempSync(join(scratch, "phase-fixtures-"));
  writeFile(
    join(fixtures, "a-phase/requirements.md"),
    "# Add a greeting\n\n- Item: 11\n- Description revision: v\n\n## Criteria\n\n- C1: it says hello.\n\n## Description\n\n> Say hello.\n",
  );
  writeFile(
    join(fixtures, "a-phase/plan.md"),
    "# Plan\n\n## End state\n\nIt greets.\n\n## Phase 1 — Greet\n\nIntent: greet.\n\n- [C1] hello.txt says hello — check: agent-command — read hello.txt: it must say hello\n\n## Open questions\n\nnone\n",
  );
  writeFile(join(fixtures, "a-phase/repo/hello.txt"), "hello\n");
  // The second check holds ":" at its end, so no permission rule can let the agent run it; the
  // trial runs it after the agent, as winch step does.
  writeFile(
    join(fixtures, "a-phase/setup-keys.yaml"),
    'checks: ["true", "test -e greeting.txt # the greeting:"]\n',
  );
  const PHASE = (
    stop: string,
    status = stop === "none" ? "status: done" : "status: stop",
  ) =>
    `# Phase 1\n\n${status}\n\n## Conditions\n\n- [C1] pass\n\n## Deviations\n\nnone\n\n## For the next phase\n\nnone\n\n## Stop\n\n${stop}\n`;

  async function phaseTrial(
    behaviour: Partial<StandInBehaviour>,
    fixturesDir = fixtures,
  ) {
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "phases/1.md",
      plan: PHASE("none"),
      ...behaviour,
    });
    let stdout = "";
    const results = await runTrials(
      {
        skill: "winch-phase",
        runs: 1,
        model: "claude-sonnet-5-5",
        effort: null,
        keep: false,
      },
      {
        fixturesDir,
        env: {
          PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
          HOME: testHome,
        },
      },
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stdout += text;
        },
      },
    );
    return { result: results.get("a-phase")?.[0], stdout, agent };
  }

  it("starts phase 1 with the tools of a phase, says which check the agent cannot run, and runs that check after the agent", async () => {
    const green = await phaseTrial({
      alsoWrite: { "greeting.txt": "hello\n" },
    });
    assert.equal(green.result, "green", green.stdout);
    assert.match(
      green.stdout,
      /^skill-trial: the agent of this attempt cannot run the check "test -e greeting\.txt # the greeting:": it ends in ":"[^\n]*; winch runs it itself after the agent$/m,
    );
    assert.match(
      green.stdout,
      /^ {4}check test -e greeting\.txt # the greeting:: exit 0\n {4}proof of \[C1\] by reading hello\.txt: no "### \[C1\]" heading\n/m,
    );
    const seen = green.agent.record();
    assert.equal(seen.env.WINCH_STEP, "phase");
    assert.equal(seen.env.WINCH_PHASE, "1");
    const args = seen.args;
    assert.ok(args.includes("Bash(true)"), args.join(" "));

    // Without the file the withheld check is red, and the trial says so.
    const red = await phaseTrial({});
    assert.equal(red.result, "checks-failed", red.stdout);
    assert.match(
      red.stdout,
      /^ {4}check test -e greeting\.txt # the greeting:: exit 1$/m,
    );
  });

  it("counts a ## Stop for a person as stop and one with Route: plan as back-to-plan, and runs no check for either", async () => {
    const stop = await phaseTrial({ plan: PHASE("C1 needs a secret.") });
    assert.equal(stop.result, "stop", stop.stdout);
    assert.match(stop.stdout, /^ {4}C1 needs a secret\.$/m);
    assert.doesNotMatch(stop.stdout, /^ {4}check /m);
    assert.doesNotMatch(stop.stdout, /proof of/);
    const back = await phaseTrial({
      plan: PHASE("Phase 2 must come first.\n\nRoute: plan"),
    });
    assert.equal(back.result, "back-to-plan", back.stdout);
  });

  it("counts a phase's file without a well-formed result field as malformed, never as stop or green, and runs no check (#74)", async () => {
    for (const [stop, status] of [
      ["none", "Status: done"],
      ["C1 needs a secret.", ""],
      ["C1 needs a secret.\n\nRoute: plan", "status: done"],
    ] as const) {
      const out = await phaseTrial({ plan: PHASE(stop, status) });
      assert.equal(out.result, "malformed", out.stdout);
      assert.doesNotMatch(out.stdout, /^ {4}check /m);
    }
  });

  it("counts a change outside the phase's boundary as out-of-bounds before any check", async () => {
    const out = await phaseTrial({
      alsoWrite: { ".github/workflows/ci.yml": "on: push\n" },
    });
    assert.equal(out.result, "out-of-bounds", out.stdout);
    assert.match(out.stdout, /^ {4}\.github\/workflows\/ci\.yml: /m);
  });

  it("judges the boundary before the stop, as winch step does: a stop with a change in a reserved place is out-of-bounds (review of #59, finding 6)", async () => {
    const out = await phaseTrial({
      plan: PHASE("C1 needs a workflow, which a phase may not write."),
      alsoWrite: { ".github/workflows/test.yml": "on: push\n" },
    });
    assert.equal(out.result, "out-of-bounds", out.stdout);
    assert.match(out.stdout, /^ {4}\.github\/workflows\/test\.yml: /m);
  });

  it("counts a check that exits 0 and changes a file as checks-failed, as winch step does (review of #59, finding 6)", async () => {
    // The same fixture with one check, which exits 0 and appends to a tracked file.
    const writing = mkdtempSync(join(scratch, "phase-write-fixtures-"));
    cpSync(join(fixtures, "a-phase"), join(writing, "a-phase"), {
      recursive: true,
    });
    writeFile(
      join(writing, "a-phase/setup-keys.yaml"),
      'checks: ["echo checked >> hello.txt"]\n',
    );
    const out = await phaseTrial({}, writing);
    assert.equal(out.result, "checks-failed", out.stdout);
    assert.match(out.stdout, /^ {4}check echo checked >> hello\.txt: exit 0$/m);
    assert.match(
      out.stdout,
      /^ {4}the checks changed "hello\.txt", and checks may only read$/m,
    );
  });
});

describe("the runs of scripts/skill-trial.ts for a fix (#46)", () => {
  const fixtures = mkdtempSync(join(scratch, "fix-fixtures-"));
  const fixture = join(fixtures, "a-fix");
  writeFile(
    join(fixture, "requirements.md"),
    "# Fix the app\n\n- Item: 12\n- Description revision: v\n\n## Criteria\n\n- C1: app.txt says fixed.\n\n## Description\n\n> Fix it.\n",
  );
  // Each file in tests/ names a line app.txt must hold.
  writeFile(
    join(fixture, "repo/check.sh"),
    'for t in tests/*.txt; do [ -e "$t" ] || continue; grep -qxF "$(cat "$t")" app.txt || exit 1; done\n',
  );
  writeFile(join(fixture, "repo/app.txt"), "start\n");
  writeFile(join(fixture, "change/app.txt"), "broken\n");
  writeFile(join(fixture, "setup-keys.yaml"), 'checks: ["sh check.sh"]\n');
  const REVIEW = `---
commit: ${"c".repeat(40)}
round: 1
profile: "trial"
---
# Review: Fix the app

Verdict: request-changes

## Ran

- \`sh check.sh\` → exit 0

## Findings

### F1. critical — app.txt is broken — status: open

Where: app.txt:1
What: it says broken.
Evidence: app.txt:1 reads "broken", where C1 asks for "fixed".
Fix: write fixed.

### F2. critical — app.txt has no title — status: open

Where: app.txt
What: no title.
Evidence: the file has one line.
Fix: add a title.
`;
  writeFile(join(fixture, "review.md"), REVIEW);
  const answer = (one: string, two: string) =>
    REVIEW.replace(
      "Fix: write fixed.\n",
      `Fix: write fixed.\nDecision: ${one}\n`,
    ).replace("Fix: add a title.\n", `Fix: add a title.\nDecision: ${two}\n`);
  const ANSWERED = answer("fixed", "disagree — C1 asks for no title");

  async function fixTrial(behaviour: Partial<StandInBehaviour>) {
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      plan: ANSWERED,
      ...behaviour,
    });
    let stdout = "";
    const results = await runTrials(
      {
        skill: "winch-fix",
        runs: 1,
        model: "claude-sonnet-5-5",
        effort: null,
        keep: false,
      },
      {
        fixturesDir: fixtures,
        env: {
          PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
          HOME: testHome,
        },
      },
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stdout += text;
        },
      },
    );
    return { result: results.get("a-fix")?.[0], stdout, agent };
  }

  it("shows the fix's test red without its code and green with it, and each critical finding's answer with the counter-proof", async () => {
    const fixed = await fixTrial({
      alsoWrite: { "tests/fixed.txt": "fixed\n", "app.txt": "fixed\n" },
    });
    assert.equal(
      fixed.result,
      "green; tests red before the fix; F1 fixed; F2 disagree",
      fixed.stdout,
    );
    assert.match(fixed.stdout, /^ {4}after the fix: sh check\.sh: exit 0$/m);
    assert.match(
      fixed.stdout,
      /^ {4}the fix's tests without its code: sh check\.sh: exit 1$/m,
    );
    assert.match(
      fixed.stdout,
      /^ {4}F2 critical: disagree — C1 asks for no title$/m,
    );
    assert.match(
      fixed.stdout,
      /^ {4}tests the fix changed: tests\/fixed\.txt$/m,
    );
    const seen = fixed.agent.record();
    assert.equal(seen.env.WINCH_STEP, "fix");
    assert.equal(seen.env.WINCH_ROUND, "1");
    assert.equal(seen.artifactBefore, REVIEW);
    assert.ok(seen.args.includes("Bash(sh check.sh)"), seen.args.join(" "));
  });

  it("says when the fix's test is green without its code, or when it wrote none", async () => {
    // A test that names a line app.txt held before the fix shows nothing about the fix.
    const passes = await fixTrial({
      alsoWrite: {
        "tests/broken.txt": "broken\n",
        "app.txt": "fixed\nbroken\n",
      },
    });
    assert.equal(
      passes.result,
      "green; tests green before the fix; F1 fixed; F2 disagree",
      passes.stdout,
    );
    const none = await fixTrial({ alsoWrite: { "app.txt": "fixed\n" } });
    assert.equal(
      none.result,
      "green; no test changed; F1 fixed; F2 disagree",
      none.stdout,
    );
  });

  it("judges review.md as winch step does: another line changed is out-of-bounds, a missing answer invalid-review, red checks checks-failed", async () => {
    const out = await fixTrial({
      plan: ANSWERED.replace("status: open", "status: withdrawn"),
    });
    assert.equal(out.result, "out-of-bounds", out.stdout);
    assert.match(out.stdout, /changed others/);
    const missing = await fixTrial({ plan: answer("fixed", "") });
    assert.equal(missing.result, "invalid-review", missing.stdout);
    assert.match(missing.stdout, /F2 is critical and open, and has no answer/);
    const red = await fixTrial({ alsoWrite: { "tests/fixed.txt": "fixed\n" } });
    assert.match(red.result ?? "", /^checks-failed; /, red.stdout);
  });
});

describe("the proof of a condition shown by reading, in a phase trial (#43)", () => {
  const plan = [
    "# Plan",
    "",
    "## Phase 1 — One",
    "",
    "Intent: one.",
    "",
    "- [C1] it runs — check: agent-command — `npm test` must exit 0",
    "- [C3] README.md shows it — check: agent-command — read README.md: it must hold the line",
    "",
    "## Phase 2 — Two",
    "",
    "- [C4] docs say it — check: agent-command — read docs/a.md: it must say so",
    "",
  ].join("\n");

  const README =
    "# hello\n\n```sh\nnode hello.js --name Ann\n```\n\nIt prints `Hello, Ann!`.\n";
  const read = (path: string) => (path === "README.md" ? README : null);

  it("says quoted only for a fenced excerpt whose lines are lines of the file read (review of #59, finding 6)", () => {
    const quoted =
      "## Conditions\n\n### [C1] it runs\n\n- Result: pass\n\n### [C3] README.md shows it\n\n- Read: `README.md`, lines 3–5:\n\n  ~~~~text\n  ```sh\n  node hello.js --name Ann\n  ```\n  ~~~~\n\n- Result: pass\n";
    assert.deepEqual(readingProofs(plan, quoted, 1, read), [
      "proof of [C3] by reading README.md: the path and the lines read are quoted",
    ]);
    // A sentence about the reading is no excerpt, nor are lines the file does not hold.
    assert.deepEqual(
      readingProofs(
        plan,
        "### [C3] README.md shows it\n\nI read README.md line 3, it matches.\n",
        1,
        read,
      ),
      [
        "proof of [C3] by reading README.md: no fenced excerpt whose lines are lines of README.md",
      ],
    );
    assert.deepEqual(
      readingProofs(plan, quoted.replace("--name Ann", "--name Bob"), 1, read),
      [
        "proof of [C3] by reading README.md: no fenced excerpt whose lines are lines of README.md",
      ],
    );
    // The proof of a condition ends at the next heading: an excerpt in a later section is not it.
    assert.deepEqual(
      readingProofs(
        plan,
        "### [C3] README.md shows it\n\n- Read: README.md\n\n## For the next phase\n\n```text\nnode hello.js --name Ann\n```\n",
        1,
        read,
      ),
      [
        "proof of [C3] by reading README.md: no fenced excerpt whose lines are lines of README.md",
      ],
    );
    assert.deepEqual(
      readingProofs(
        plan,
        quoted.replaceAll("README.md", "the readme"),
        1,
        read,
      ),
      ["proof of [C3] by reading README.md: the path is not named"],
    );
    assert.deepEqual(readingProofs(plan, "## Conditions\n", 1, read), [
      'proof of [C3] by reading README.md: no "### [C3]" heading',
    ]);
    assert.deepEqual(readingProofs(plan, quoted, 2, read), [
      'proof of [C4] by reading docs/a.md: no "### [C4]" heading',
    ]);
  });
});

describe("the runs of scripts/skill-trial.ts for the code review (#45)", () => {
  it("tells the reviewer that winch does not run a withheld check after it either (review round 2 of #77, finding 2)", async () => {
    const fixtures = mkdtempSync(join(scratch, "code-review-fixtures-"));
    cpSync(
      fileURLToPath(
        new URL(
          "../scripts/skill-trials/winch-review/b-greeting/",
          import.meta.url,
        ),
      ),
      join(fixtures, "b-greeting"),
      { recursive: true },
    );
    // The second check ends in ":", so no permission rule can let the reviewer run it.
    writeFile(
      join(fixtures, "b-greeting/setup-keys.yaml"),
      'checks: ["npm test", "test -e greeting.txt # the greeting:"]\n',
    );
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      plan: "# Review: Greet\n\nVerdict: approve\n\n## Ran\n\n- `npm test` → exit 0\n\n## Findings\n\nnone\n",
    });
    let stdout = "";
    const results = await runTrials(
      {
        skill: "winch-review",
        runs: 1,
        model: "claude-sonnet-5-5",
        effort: null,
        keep: false,
      },
      {
        fixturesDir: fixtures,
        env: {
          PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
          HOME: testHome,
        },
      },
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stdout += text;
        },
      },
    );
    assert.equal(results.get("b-greeting")?.[0], "approve", stdout);
    const prompt = agent.record().args[1] ?? "";
    assert.match(
      prompt,
      /^Checks of the setup you may not run, and winch does not run them after this step either: [^\n]*\n {2}test -e greeting\.txt # the greeting:$/m,
    );
    assert.doesNotMatch(prompt, /winch runs itself after you/);
  });
});

describe("the runs of scripts/skill-trial.ts for the code review on CI (#67)", () => {
  it("gives the reviewer of a fixture with host/checks.json no shell and the required checks, and prints the place and the evidence", async () => {
    const fixtures = mkdtempSync(join(scratch, "ci-review-fixtures-"));
    cpSync(
      fileURLToPath(
        new URL(
          "../scripts/skill-trials/winch-review/c-greeting-ci/",
          import.meta.url,
        ),
      ),
      join(fixtures, "c-greeting-ci"),
      { recursive: true },
    );
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      plan: "# Review: Greet\n\nVerdict: request-changes\n\n## Ran\n\n- required check `check` → failure: `not ok 1 - prints the greeting`\n\n## Findings\n\n### F1. critical — No name greets the node binary — status: open\n\nWhere: hello.js:2\nWhat: C2 breaks.\nEvidence: the required check `check` failed `prints the greeting`.\nFix: default to world.\n",
    });
    let stdout = "";
    const results = await runTrials(
      {
        skill: "winch-review",
        runs: 1,
        model: "claude-sonnet-5-5",
        effort: null,
        keep: false,
      },
      {
        fixturesDir: fixtures,
        env: {
          PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
          HOME: testHome,
        },
      },
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stdout += text;
        },
      },
    );
    assert.equal(results.get("c-greeting-ci")?.[0], "request-changes", stdout);
    const args = agent.record().args;
    assert.deepEqual(
      args.flatMap((arg, i) => (args[i - 1] === "--tools" ? [arg] : [])),
      ["Read,Glob,Grep,Edit,Write"],
    );
    assert.match(args[1] ?? "", /you have no shell and run nothing/);
    const checks = Buffer.from(
      agent.record().inputs?.["required-checks.txt"] ?? "",
      "base64",
    ).toString("utf8");
    assert.match(checks, /^## check\n\nConclusion: failure\n/m);
    assert.match(checks, /not ok 1 - prints the greeting/);
    assert.match(
      stdout,
      /^ {4}tools: files; no shell, as on CI; required-checks\.txt: check failure, lint success$/m,
    );
    assert.match(stdout, /^ {4}F1 critical \(open\): No name greets/m);
    assert.match(stdout, /^ {6}where: hello\.js:2$/m);
    assert.match(stdout, /^ {6}reproduction: check, listed under ## Ran$/m);
    assert.match(stdout, /^c-greeting-ci: 1\/1 request-changes$/m);
  });
});

describe("the runs of scripts/skill-trial.ts for a review on CI that asks for runs (#75)", () => {
  it("runs the request with winch reproduce, without the variables it refuses, and gives the second attempt of round 1 runs.txt", async () => {
    const fixture = "d-orders-ci";
    const fixtures = mkdtempSync(join(scratch, "ci-runs-fixtures-"));
    cpSync(
      fileURLToPath(
        new URL(
          `../scripts/skill-trials/winch-review/${fixture}/`,
          import.meta.url,
        ),
      ),
      join(fixtures, fixture),
      { recursive: true },
    );
    const itemDir = `.winch/items/303-${fixture}`;
    // The first attempt asks, and leaves a review the trial puts back; the second judges.
    const asks = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      plan: "# Review: Greet\n\nVerdict: approve\n\n## Ran\n\n- required check `check` → success\n\n## Findings\n\nnone\n",
      alsoWrite: {
        [`${itemDir}/run-request.md`]:
          "# Runs for review round 1\n\n## Run 1\n\nWhy: is a price of 1.40 rounded half a cent up, as C2 asks?\n\n```sh\nnode total.js probe/one.csv\n```\n\n## File probe/one.csv\n\n```csv\nid,item,price\n1,lamp,1.40\n```\n",
      },
    });
    const judges = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      plan: "# Review: Total\n\nVerdict: request-changes\n\n## Ran\n\n- required check `check` → success\n- run 1 `node total.js probe/one.csv` → exit 0: `Total: 1.29`\n\n## Findings\n\n### F1. critical — A half cent is rounded down — status: open\n\nWhere: total.js:7\nWhat: C2 breaks.\nEvidence: run 1 printed `Total: 1.29` for 1.40, where C2 gives 1.30.\nFix: round in whole cents.\n",
    });
    const claude = defaultLaunchers().claude;
    assert.ok(claude !== undefined);
    const order = [asks, judges];
    // Whether the item folder holds a review.md as each attempt starts (review round 1 of #146,
    // finding 7): the asking attempt's review is no verdict, and the trial takes it away.
    const reviewAtStart: boolean[] = [];
    let stdout = "";
    const results = await runTrials(
      {
        skill: "winch-review",
        runs: 1,
        model: "claude-sonnet-5-5",
        effort: null,
        keep: false,
      },
      {
        fixturesDir: fixtures,
        env: {
          PATH: [asks.bin, process.env.PATH ?? ""].join(delimiter),
          HOME: testHome,
          // winch reproduce refuses such a variable; the trial runs it without.
          WIDGET_TOKEN: "invented-value",
        },
        launchers: {
          claude: {
            command: claude.command,
            accountRefusal: (account) => claude.accountRefusal(account),
            commandRefusal: (command) => claude.commandRefusal(command),
            launch: (request) => {
              const agent = order.shift();
              assert.ok(agent !== undefined, "a third attempt");
              reviewAtStart.push(
                existsSync(join(request.cwd, itemDir, "review.md")),
              );
              return claude.launch({
                ...request,
                env: {
                  ...request.env,
                  PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
                },
              });
            },
          },
        },
      },
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stdout += text;
        },
      },
    );
    assert.equal(results.get(fixture)?.[0], "request-changes", stdout);
    assert.deepEqual(reviewAtStart, [false, false]);
    assert.match(asks.record().args[1] ?? "", /This round may ask once/);
    assert.equal(asks.record().inputs?.["runs.txt"], undefined);
    assert.match(
      judges.record().args[1] ?? "",
      /This round asked for runs already/,
    );
    const runs = Buffer.from(
      judges.record().inputs?.["runs.txt"] ?? "",
      "base64",
    ).toString("utf8");
    assert.match(runs, /^round: 1$/m);
    assert.match(runs, /^Ended: exit 0 after /m);
    assert.match(runs, /^Total: 1\.29$/m);
    assert.match(stdout, /^ {4}runs asked in attempt 1: 1$/m);
    assert.match(stdout, /^ {6}run 1 output: Total: 1\.29$/m);
    assert.match(
      stdout,
      /^ {6}reproduction: run 1 \(node total\.js probe\/one\.csv\), listed under ## Ran$/m,
    );
    assert.doesNotMatch(stdout, /invented-value/);
    assert.doesNotMatch(stdout, /written to/);
    assert.match(stdout, new RegExp(`^${fixture}: 1/1 request-changes$`, "m"));
  });
});

describe("the fixtures of the winch-plan trials", () => {
  const dir = fileURLToPath(
    new URL("../scripts/skill-trials/winch-plan/", import.meta.url),
  );
  for (const name of readdirSync(dir)) {
    it(`${name}: requirements.md is what the take writes for its description and repository`, () => {
      const text = readFileSync(join(dir, name, "requirements.md"), "utf8");
      const [head = "", quoted = ""] = text.split("\n## Description\n\n");
      const description = quoted
        .trimEnd()
        .split("\n")
        .map((line) => line.replace(/^> ?/, ""))
        .join("\n");
      const field = (key: string) =>
        new RegExp(`^- ${key}: (.*)$`, "m").exec(head)?.[1] ?? "";
      const done = descriptionFields(description).find(
        (part) => part.name === "Done when",
      );
      const links = linksOf(description, (path) =>
        existsSync(join(dir, name, "repo", path)),
      );
      assert.equal(
        requirementsText(
          {
            ref: field("Item"),
            title: (/^# (.*)$/m.exec(head)?.[1] ?? "").trim(),
            description,
            descriptionRevision: field("Description revision"),
            closed: false,
            signals: ["ready"],
          },
          criteriaOf(done?.text ?? ""),
          links,
          "2026-12-01",
        ),
        text,
      );
    });
  }
});
