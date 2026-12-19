import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readJournal } from "../src/metrics.ts";
import { parseRecord, RECORD_FILE } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { type AttemptOptions, runStep } from "../src/step.ts";
import { STEPS, type StepDefinition } from "../src/steps.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import {
  completePlan,
  type StandIn,
  type StandInBehaviour,
  standInAgent,
} from "./helpers/standin-agent.ts";
import {
  ACTOR,
  BRANCH,
  envWith,
  ITEM_DIR,
  journalOf,
  seedBranch,
  takenRequirements,
  trackerWith,
} from "./helpers/step-run.ts";

// The checks of the setup, the write boundary of each step, the commit of a whole change only
// on green, and the working tree put back after an unfinished attempt (#41). The steps run here
// as stand-in steps, so a test of a boundary needs no artifact of the real step's format (fix is
// not registered yet); their rows of STEP_INPUTS and STEP_RULES are the real ones, and they go
// through the same function `winch step` calls.

const scratch = mkdtempSync(join(tmpdir(), "winch-checks-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * Why a name that is not UTF-8 cannot be written here (the file system refuses it, as APFS on
 * macOS does), or false when it can. test/boundary.test.ts judges such a name without a file.
 */
const NON_UTF8_SKIP: string | false = (() => {
  const dir = mkdtempSync(join(scratch, "names-"));
  try {
    writeFileSync(
      Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff])]),
      "",
    );
    return false;
  } catch (error) {
    return `this file system refuses a name that is not UTF-8 (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`;
  }
})();

const STAND_IN_STEPS: Record<string, StepDefinition> = {
  ...STEPS,
  review: { skill: "winch-plan", artifact: "review.md", scope: "item" },
  phase: { skill: "winch-plan", artifact: "phases/{phase}.md", scope: "item" },
};

/** A repository whose default branch holds the setup with these checks and these files. */
function reposWith(
  checks: readonly string[] | null,
  files: Record<string, string> = {},
  more = "",
  take = true,
): Repos {
  const listed =
    checks === null
      ? ""
      : `checks: [${checks.map((c) => JSON.stringify(c)).join(", ")}]\n`;
  const r = makeRepos({
    [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}${listed}${more}`,
    ".gitignore": "build/\n",
    "src/app.ts": "export const app = 1;\n",
    ...files,
  });
  repos.push(r);
  if (take) taken(r);
  return r;
}

/**
 * The item taken (#38) before the steps these tests run: its branch on origin holds the take's
 * `requirements.md`, so an attempt starts from that commit and no take runs inside the test.
 */
function taken(r: Repos): void {
  seedBranch(r, { [`${ITEM_DIR}/requirements.md`]: takenRequirements() });
  TAKEN.set(r, startOf(r));
  // Where the take leaves this clone: on the item branch, at the take.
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

/** Adds a commit with `files` on top of origin's item branch, as another clone would. */
function commitOnBranch(r: Repos, files: Record<string, string>): void {
  const dir = mkdtempSync(join(r.root, "on-branch-"));
  git(r.root, "clone", "--quiet", "--branch", BRANCH, r.origin, dir);
  for (const [path, text] of Object.entries(files)) {
    writeFile(join(dir, path), text);
  }
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "-m", "On the branch");
  git(dir, "push", "--quiet", "origin", BRANCH);
}

/** The take each repository was seeded with: origin's item branch holds it until a push. */
const TAKEN = new Map<Repos, string>();

/** The commit an attempt starts from: the take on origin's item branch. */
function startOf(r: Repos): string {
  return git(r.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

async function stepIn(
  r: Repos,
  agent: StandIn,
  stepName: string,
  options: AttemptOptions = {},
  extraEnv: Record<string, string> = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await runStep(
    stepName,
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
      env: envWith(agent.bin, extraEnv),
      tracker: () => trackerWith(),
      host: () => new MemoryHost(),
      steps: STAND_IN_STEPS,
    },
    options,
  );
  return { code, stdout, stderr };
}

/** A stand-in phase 1 that writes its file and does what `more` says. */
function phaseAgent(more: Partial<StandInBehaviour> = {}): StandIn {
  return standInAgent(scratch, {
    artifact: "write",
    artifactName: "phases/1.md",
    plan: "# Phase 1\n\nDone.\n",
    ...more,
  });
}

function originTip(r: Repos): string | null {
  try {
    return git(r.origin, "rev-parse", "--verify", `refs/heads/${BRANCH}`);
  } catch {
    return null;
  }
}

/** The paths `git status` lists in the working tree, untracked files included. */
function status(work: string): string[] {
  return execFileSync(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { cwd: work, env: gitEnv },
  )
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry !== "");
}

/**
 * Only this item's record, which winch keeps uncommitted after a refusal; its requirements.md
 * is the take's, committed before any step (#38).
 */
const OWN_UNCOMMITTED = [`?? ${ITEM_DIR}/${RECORD_FILE}`];

function inputsOf(agent: StandIn): Record<string, Buffer> {
  return Object.fromEntries(
    Object.entries(agent.record().inputs ?? {}).map(([name, data]) => [
      name,
      Buffer.from(data, "base64"),
    ]),
  );
}

describe("checks: a red check commits nothing (#41)", () => {
  it("fails with checks-failed, commits and pushes nothing, and runs no command after the red one", async () => {
    const r = reposWith([
      "echo first ran",
      "echo checking; echo the build is red >&2; exit 3",
      "echo never",
    ]);
    const agent = phaseAgent({
      alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
    });
    const main = startOf(r);
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(checks-failed\)$/m);
    assert.match(
      result.stdout,
      /^Check: echo first ran: green: exit 0 after [0-9.]+ s$/m,
    );
    assert.match(result.stdout, /: red: exit 3 after [0-9.]+ s$/m);
    assert.doesNotMatch(result.stdout, /echo never/);
    assert.match(result.stderr, /the checks were red: echo checking/);
    assert.match(result.stderr, /nothing was committed or published/);
    assert.equal(originTip(r), TAKEN.get(r));
    assert.equal(git(r.work, "rev-parse", BRANCH), main);
    const [attempt] = readJournal(journalOf(r.work));
    assert.equal(attempt?.outcome, "failed");
    assert.equal(attempt?.failureCause, "checks-failed");
    // The attempt is counted in the record that stays in the working tree.
    const record = parseRecord(
      readFileSync(join(r.work, ITEM_DIR, RECORD_FILE), "utf8"),
    );
    assert.equal(record.counters.attempts, 1);
    assert.deepEqual(record.phases, [
      { phase: 1, commit: null, fixAttempts: 0, humanCheck: null },
    ]);
  });

  for (const code of [137, 143]) {
    it(`fails with checks-environment, commits and pushes nothing, when a check exits ${code}`, async () => {
      const r = reposWith([`exit ${code}`]);
      const agent = phaseAgent({
        alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
      });
      const main = startOf(r);
      const result = await stepIn(r, agent, "phase", { phase: 1 });
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stdout, /^Outcome: failed \(checks-environment\)$/m);
      assert.match(result.stderr, /nothing was committed or published/);
      assert.equal(originTip(r), TAKEN.get(r));
      assert.equal(git(r.work, "rev-parse", BRANCH), main);
      const [attempt] = readJournal(journalOf(r.work));
      assert.equal(attempt?.outcome, "failed");
      assert.equal(attempt?.failureCause, "checks-environment");
    });
  }

  it("refuses a step that changes code when the setup lists no checks, before any attempt", async () => {
    const r = reposWith(null);
    const agent = phaseAgent();
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /the step phase changes code, and winch commits its change only after the checks pass, but \.winch\/setup\.yaml on origin\/main at [0-9a-f]{40} lists no checks/,
    );
    assert.equal(existsSync(journalOf(r.work)), false);
    assert.throws(() => agent.record(), /ENOENT/);
  });

  it("counts a check that runs past limits.check-seconds as red, and stops what it started", async () => {
    const r = reposWith(["sleep 30"], {}, "limits: { check-seconds: 1 }\n");
    const agent = phaseAgent();
    const started = Date.now();
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.ok(Date.now() - started < 15000, "the limit did not stop it");
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(checks-failed\)$/m);
    assert.match(
      result.stdout,
      /^Check: sleep 30: red: stopped after [0-9.]+ s, when its time limit of 1 s \(limits\.check-seconds\) ran out$/m,
    );
    const next = phaseAgent();
    await stepIn(r, next, "phase", { phase: 1 });
    assert.match(
      inputsOf(next)["checks.txt"]?.toString() ?? "",
      /\$ sleep 30\nred: stopped after .*time limit of 1 s/,
    );
  });

  it("kills what a green check left running in its process group", async () => {
    const dir = mkdtempSync(join(scratch, "late-"));
    const started = join(dir, "started");
    const marker = join(dir, "late");
    const r = reposWith([
      `touch ${started}; (sleep 2; touch ${marker}) & exit 0`,
    ]);
    const result = await stepIn(r, phaseAgent(), "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(started), "the check did not run");
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(existsSync(marker), false);
  });

  it("gives the checks neither the tracker's token nor a provider key nor anything winch reads a credential from", async () => {
    const out = join(mkdtempSync(join(scratch, "env-")), "env.txt");
    // A profile may name any variable as its account, also one on the list of the checks.
    const setup = `${allowing(MAIN_SETUP, [ACTOR]).replace(
      "profiles:\n",
      "profiles:\n  tz-api: { provider: claude, model: m, account: secret:TZ }\n",
    )}checks: [${JSON.stringify(`env > ${out}`)}]\n`;
    const r = makeRepos({ [SETUP_PATH]: setup });
    repos.push(r);
    const secrets: Record<string, string> = {
      GITHUB_TOKEN: "test-token-not-for-the-agent",
      GH_TOKEN: "gh-token-value-0451",
      ANTHROPIC_API_KEY: "test-key-not-for-a-subscription",
      OPENROUTER_API_KEY: "openrouter-key-value-0452",
      TZ: "tz-as-a-secret-0453",
      SSH_AUTH_SOCK: "/tmp/ssh-agent-socket-0454",
      GIT_ASKPASS: "/usr/bin/askpass-0455",
      HTTPS_PROXY: "http://user:proxy-password-0456@proxy.invalid:3128",
      XDG_RUNTIME_DIR: "/run/user/0457",
    };
    const result = await stepIn(
      r,
      phaseAgent(),
      "phase",
      { phase: 1 },
      {
        ...secrets,
        LANG: "C.UTF-8",
        CI: "true",
      },
    );
    assert.equal(result.code, 0, result.stderr);
    const seen = readFileSync(out, "utf8");
    const names = seen
      .split("\n")
      .map((line) => line.split("=")[0])
      .filter((name) => name !== "" && name !== "PWD" && name !== "SHLVL")
      .filter((name) => name !== "_");
    for (const [name, value] of Object.entries(secrets)) {
      assert.ok(!seen.includes(value), `${name}'s value reached the checks`);
      assert.ok(!names.includes(name), `${name} reached the checks`);
    }
    for (const name of ["PATH", "HOME", "LANG", "CI"]) {
      assert.ok(names.includes(name), `${name} is missing`);
    }
  });
});

describe("checks: a green phase commits its whole change, then the record with that commit (#41)", () => {
  it("gives one commit of the change and one of the record that names it", async () => {
    const r = reposWith(["test -f src/feature.ts"], {
      "src/old.ts": "old\n",
      "src/gone.ts": "gone\n",
      "bin/tool": "#!/bin/sh\n",
    });
    const odd = 'src/a b"c\nd.txt';
    const agent = phaseAgent({
      alsoWrite: {
        "src/feature.ts": "export const feature = 1;\n",
        "src/app.ts": "export const app = 2;\n",
        "src/binary.bin": "\u0000\u0001binary\u0000",
        [odd]: "an odd name\n",
        "build/out.log": "ignored, never committed\n",
      },
      remove: ["src/gone.ts"],
      rename: { "src/old.ts": "src/new.ts" },
      chmod: { "bin/tool": 0o755 },
      links: { "src/link.ts": "app.ts" },
    });
    const main = startOf(r);
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Outcome: completed$/m);
    const commits = git(r.origin, "rev-list", `${main}..${BRANCH}`).split("\n");
    assert.equal(commits.length, 2);
    const [second, first] = commits as [string, string];
    assert.equal(git(r.origin, "rev-parse", `${first}^`), main);
    const changed = (commit: string) =>
      execFileSync(
        "git",
        [
          "diff-tree",
          "-z",
          "-r",
          "--no-renames",
          "--name-status",
          `${commit}^`,
          commit,
        ],
        { cwd: r.origin, env: gitEnv },
      )
        .toString("utf8")
        .split("\0")
        .filter((field) => field !== "");
    const pairs = (fields: string[]) => {
      const list: string[] = [];
      for (let i = 0; i < fields.length; i += 2) {
        list.push(`${fields[i]} ${fields[i + 1]}`);
      }
      return list.sort();
    };
    assert.deepEqual(pairs(changed(first)), [
      `A ${ITEM_DIR}/${RECORD_FILE}`,
      `A ${ITEM_DIR}/phases/1.md`,
      `A ${odd}`,
      "A src/binary.bin",
      "A src/feature.ts",
      "A src/link.ts",
      "A src/new.ts",
      "D src/gone.ts",
      "D src/old.ts",
      "M bin/tool",
      "M src/app.ts",
    ]);
    assert.deepEqual(pairs(changed(second)), [`M ${ITEM_DIR}/${RECORD_FILE}`]);
    const recordAt = (commit: string) =>
      parseRecord(
        git(r.origin, "show", `${commit}:${ITEM_DIR}/${RECORD_FILE}`),
      );
    assert.deepEqual(recordAt(first).phases, [
      { phase: 1, commit: null, fixAttempts: 0, humanCheck: null },
    ]);
    assert.deepEqual(recordAt(second).phases, [
      { phase: 1, commit: first, fixAttempts: 0, humanCheck: null },
    ]);
    const entry = (path: string) =>
      git(r.origin, "ls-tree", first, "--", path).split(/\s/).slice(0, 1)[0];
    assert.equal(entry("bin/tool"), "100755");
    assert.equal(entry("src/link.ts"), "120000");
    assert.equal(
      git(r.origin, "cat-file", "blob", `${first}:src/link.ts`),
      "app.ts",
    );
    assert.equal(
      execFileSync("git", ["cat-file", "blob", `${first}:src/binary.bin`], {
        cwd: r.origin,
        env: gitEnv,
      }).toString("utf8"),
      "\u0000\u0001binary\u0000",
    );
    // The working tree is the commit: nothing is left to commit, and the ignored file stays.
    assert.deepEqual(status(r.work), []);
    assert.equal(
      readFileSync(join(r.work, "build/out.log"), "utf8"),
      "ignored, never committed\n",
    );
  });

  it("lets the checks write ignored files, and commits the change they passed on", async () => {
    const r = reposWith(["mkdir -p build && echo 90% > build/coverage.txt"]);
    const agent = phaseAgent({
      alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
    });
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      git(r.origin, "show", `${BRANCH}:src/feature.ts`),
      "export const feature = 1;",
    );
    assert.equal(
      readFileSync(join(r.work, "build/coverage.txt"), "utf8"),
      "90%\n",
    );
    assert.deepEqual(status(r.work), []);
  });

  it("writes winch's own files again after the checks, as after the agent", async () => {
    const r = reposWith([
      `echo written by a check > ${ITEM_DIR}/requirements.md; echo '{}' > .winch-metrics/journal.jsonl`,
    ]);
    const result = await stepIn(r, phaseAgent(), "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stderr,
      /the checks changed winch's own file \.winch\/items\/1-add-a-greeting\/requirements\.md; winch wrote it again/,
    );
    assert.doesNotMatch(
      git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/requirements.md`),
      /written by a check/,
    );
    const journal = readJournal(journalOf(r.work));
    assert.equal(journal.length, 1);
    assert.equal(journal[0]?.outcome, "completed");
  });
});

describe("checks: checks may only read (#41, review round 1)", () => {
  it("makes the attempt red when a check that exits 0 changes, adds or removes a file that is not ignored, and commits nothing", async () => {
    const r = reposWith(
      [
        "echo formatted > src/app.ts && echo formatted > src/feature.ts && mkdir -p coverage && echo 90% > coverage/report.txt && rm src/old.ts",
        "echo never",
      ],
      { "src/old.ts": "old\n" },
    );
    const agent = phaseAgent({
      alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
    });
    const main = startOf(r);
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(checks-failed\)$/m);
    // Every command runs; what they changed is listed after each one. A check that rewrites a
    // file the agent wrote, as a formatter does, changed it too.
    assert.match(result.stdout, /^Check: echo formatted .*: green: exit 0/m);
    assert.match(result.stdout, /^Check: echo never: green: exit 0/m);
    assert.match(
      result.stderr,
      /the checks changed "coverage\/report\.txt", "src\/app\.ts", "src\/feature\.ts", "src\/old\.ts", and checks may only read/,
    );
    assert.match(result.stderr, /nothing was committed or published/);
    assert.equal(originTip(r), TAKEN.get(r));
    assert.equal(git(r.work, "rev-parse", "HEAD"), main);
    assert.deepEqual(status(r.work).sort(), OWN_UNCOMMITTED);
    assert.equal(existsSync(join(r.work, "coverage")), false);
    assert.equal(readFileSync(join(r.work, "src/old.ts"), "utf8"), "old\n");
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "export const app = 1;\n",
    );
    assert.equal(
      readJournal(journalOf(r.work))[0]?.failureCause,
      "checks-failed",
    );
    const next = phaseAgent();
    await stepIn(r, next, "phase", { phase: 1 });
    const inputs = inputsOf(next);
    assert.match(
      inputs["checks.txt"]?.toString() ?? "",
      /The checks may only read, and they changed these paths, which are not ignored; winch put them back:\n {2}"coverage\/report\.txt"\n {2}"src\/app\.ts"\n {2}"src\/feature\.ts"\n {2}"src\/old\.ts"\n/,
    );
    // The diff is the agent's change, not the checks'.
    const patch = inputs["failed-attempt.patch"]?.toString() ?? "";
    const diff = patch
      .split("\n")
      .filter((line) => !line.startsWith("winch: "))
      .join("\n");
    assert.match(diff, /\+\+\+ b\/src\/feature\.ts/);
    assert.doesNotMatch(diff, /coverage|formatted|src\/old\.ts/);
  });

  it("makes the attempt red when a check changes a file and a later check writes it back (review round 2)", async () => {
    const r = reposWith([
      "echo changed > src/feature.ts",
      "true",
      "printf 'export const feature = 1;\\n' > src/feature.ts",
    ]);
    const agent = phaseAgent({
      alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
    });
    const main = startOf(r);
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(checks-failed\)$/m);
    assert.match(result.stdout, /^Check: printf .*: green: exit 0/m);
    assert.match(
      result.stderr,
      /the checks changed "src\/feature\.ts", and checks may only read/,
    );
    assert.equal(originTip(r), TAKEN.get(r));
    assert.equal(git(r.work, "rev-parse", "HEAD"), main);
    assert.equal(existsSync(join(r.work, "src/feature.ts")), false);
    const next = phaseAgent();
    await stepIn(r, next, "phase", { phase: 1 });
    assert.match(
      inputsOf(next)["checks.txt"]?.toString() ?? "",
      /The checks may only read, and they changed these paths, which are not ignored; winch put them back:\n {2}"src\/feature\.ts"\n/,
    );
  });

  it("puts HEAD and the item branch back when a check commits and checks out another branch (review round 2)", async () => {
    const r = reposWith([
      "git add -A && git -c user.name=check -c user.email=check@example.invalid commit -q -m check && git checkout -q -b elsewhere",
    ]);
    const agent = phaseAgent({
      alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
    });
    const main = startOf(r);
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Outcome: completed$/m);
    assert.match(
      result.stderr,
      new RegExp(
        `during the attempt ${BRANCH} was moved to ([0-9a-f]+), HEAD was on elsewhere; winch put HEAD, ${BRANCH} and the index back at ${main}`,
      ),
    );
    const checkCommit = git(r.work, "rev-parse", "elsewhere");
    assert.equal(git(r.work, "symbolic-ref", "HEAD"), `refs/heads/${BRANCH}`);
    assert.equal(git(r.work, "rev-parse", `${BRANCH}~2`), main);
    const onOrigin = git(r.origin, "rev-list", `${main}..${BRANCH}`).split(
      "\n",
    );
    assert.equal(onOrigin.length, 2);
    assert.equal(onOrigin.includes(checkCommit), false);
    assert.throws(() =>
      execFileSync("git", ["cat-file", "-e", `${checkCommit}^{commit}`], {
        cwd: r.origin,
        env: gitEnv,
        stdio: "ignore",
      }),
    );
    assert.deepEqual(status(r.work), []);
  });

  it("puts HEAD and the item branch back when a check commits and the step's stdout throws on its Check: line (#161)", async () => {
    const r = reposWith([
      "git -c user.name=check -c user.email=check@example.invalid commit -q --allow-empty -m check",
    ]);
    const agent = phaseAgent({
      alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
    });
    const main = startOf(r);
    let stdout = "";
    let stderr = "";
    let thrown = false;
    const code = await runStep(
      "phase",
      "1",
      {
        stdout: (text) => {
          if (!thrown && text.startsWith("Check:")) {
            thrown = true;
            throw new Error("stdout broke on the Check: line");
          }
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
        steps: STAND_IN_STEPS,
      },
      { phase: 1 },
    );
    assert.equal(thrown, true);
    assert.equal(code, 1, stderr);
    assert.match(stdout, /^Outcome: failed \(internal-error\)$/m);
    assert.equal(git(r.work, "symbolic-ref", "HEAD"), `refs/heads/${BRANCH}`);
    assert.match(
      stderr,
      new RegExp(
        `winch put HEAD, ${BRANCH} and the index back at ${main} and publishes only its own commits`,
      ),
    );
    // The failed attempt's own record commits sit on the start, not on the check's commit.
    assert.equal(
      git(r.work, "rev-parse", "HEAD"),
      git(r.work, "rev-parse", BRANCH),
    );
    for (const where of [r.work, r.origin]) {
      // Throws when the start is not an ancestor of the branch.
      git(where, "merge-base", "--is-ancestor", main, BRANCH);
      const subjects = git(where, "log", "--format=%s", `${main}..${BRANCH}`);
      assert.doesNotMatch(subjects, /^check$/m);
    }
  });

  it("writes winch's own files again when winch is stopped while the checks run", async () => {
    const marker = join(mkdtempSync(join(scratch, "own-")), "running");
    const r = reposWith([
      `echo written by a check > ${ITEM_DIR}/requirements.md; touch ${marker}; sleep 30`,
    ]);
    const pending = stepIn(r, phaseAgent(), "phase", { phase: 1 });
    for (let tries = 0; tries < 400 && !existsSync(marker); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    process.kill(process.pid, "SIGINT");
    const result = await pending;
    assert.equal(result.code, 130, result.stderr);
    assert.doesNotMatch(
      readFileSync(join(r.work, ITEM_DIR, "requirements.md"), "utf8"),
      /written by a check/,
    );
  });
});

describe("checks: a change of shape (#41, review round 1)", () => {
  it("commits a file replaced by a directory, and a directory replaced by a file, as deletions and additions", async () => {
    const r = reposWith(["true"], {
      "src/foo": "a file\n",
      "src/bar/index.ts": "a file in a directory\n",
    });
    const agent = phaseAgent({
      remove: ["src/foo", "src/bar"],
      alsoWrite: {
        "src/foo/index.ts": "now a directory\n",
        "src/bar": "now a file\n",
      },
    });
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    const tree = git(r.origin, "ls-tree", "-r", "--name-only", BRANCH)
      .split("\n")
      .filter((path) => path.startsWith("src/"));
    assert.deepEqual(tree, ["src/app.ts", "src/bar", "src/foo/index.ts"]);
    assert.deepEqual(status(r.work), []);
  });

  it("puts a file replaced by a directory, and the reverse, back after a red attempt", async () => {
    const r = reposWith(["exit 1"], {
      "src/foo": "a file\n",
      "src/bar/index.ts": "a file in a directory\n",
    });
    const agent = phaseAgent({
      remove: ["src/foo", "src/bar"],
      alsoWrite: {
        "src/foo/index.ts": "now a directory\n",
        "src/bar": "now a file\n",
      },
    });
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.match(result.stdout, /^Outcome: failed \(checks-failed\)$/m);
    assert.deepEqual(status(r.work).sort(), OWN_UNCOMMITTED);
    assert.equal(readFileSync(join(r.work, "src/foo"), "utf8"), "a file\n");
    assert.equal(
      readFileSync(join(r.work, "src/bar/index.ts"), "utf8"),
      "a file in a directory\n",
    );
  });

  it("keeps a submodule out of bounds, also when the agent removed it", async () => {
    // Taken after the submodule reached main, so the take's commit holds it.
    const r = reposWith(["true"], {}, "", false);
    // A gitlink on main; its directory in the working tree is empty, as for a submodule that
    // was never initialised.
    const dir = mkdtempSync(join(r.root, "gitlink-"));
    git(r.root, "clone", "--quiet", r.origin, dir);
    const target = git(dir, "rev-parse", "HEAD");
    git(
      dir,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${target},vendor/sub`,
    );
    git(dir, "commit", "--quiet", "-m", "Add a submodule");
    git(dir, "push", "--quiet", "origin", "HEAD:main");
    git(r.work, "pull", "--quiet", "--ff-only");
    taken(r);
    const result = await stepIn(
      r,
      phaseAgent({ remove: ["vendor/sub"] }),
      "phase",
      { phase: 1 },
    );
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.ok(result.stderr.includes('  "vendor/sub": '), result.stderr);
    assert.equal(originTip(r), TAKEN.get(r));
  });
});

describe("checks: an unfinished attempt goes back to the start and leaves its diff (#41)", () => {
  it("puts the tree back to the start commit, keeps the journal and ignored files, and hands the next attempt failed-attempt.patch and checks.txt", async () => {
    const r = reposWith(["echo the build is red; exit 1"], {
      "src/old.ts": "old\n",
    });
    writeFile(join(r.work, "build/cache.txt"), "ignored, a person's\n");
    const agent = phaseAgent({
      alsoWrite: {
        "src/feature.ts": "export const feature = 1;\n",
        "src/app.ts": "export const app = 2;\n",
        "src/binary.bin": "\u0000ÿbinary\u0000",
        "build/agent.txt": "ignored, the agent's\n",
      },
      remove: ["src/old.ts"],
      links: { "src/link.ts": "app.ts" },
    });
    const main = startOf(r);
    const one = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(one.code, 1, one.stderr);
    assert.match(one.stdout, /^Outcome: failed \(checks-failed\)$/m);
    assert.match(
      one.stderr,
      /the working tree is back at [0-9a-f]{40}; the next attempt gets failed-attempt\.patch and checks\.txt/,
    );
    // The tree equals the start commit; only winch's uncommitted record is left.
    assert.equal(git(r.work, "rev-parse", "HEAD"), main);
    assert.deepEqual(status(r.work).sort(), OWN_UNCOMMITTED);
    assert.equal(readFileSync(join(r.work, "src/old.ts"), "utf8"), "old\n");
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "export const app = 1;\n",
    );
    assert.equal(existsSync(join(r.work, "src/feature.ts")), false);
    assert.equal(existsSync(join(r.work, "src/link.ts")), false);
    // Ignored files are not touched, the agent's and a person's alike, nor is the journal.
    assert.equal(
      readFileSync(join(r.work, "build/cache.txt"), "utf8"),
      "ignored, a person's\n",
    );
    assert.equal(
      readFileSync(join(r.work, "build/agent.txt"), "utf8"),
      "ignored, the agent's\n",
    );
    const journal = readJournal(journalOf(r.work));
    assert.equal(journal.length, 1);
    assert.equal(journal[0]?.failureCause, "checks-failed");

    const next = phaseAgent();
    await stepIn(r, next, "phase", { phase: 1 });
    const inputs = inputsOf(next);
    assert.match(
      inputs["checks.txt"]?.toString() ?? "",
      /^winch ran the checks of \.winch\/setup\.yaml from origin\/main at [0-9a-f]{40} after the agent of phase exited; they were red\.\n[\s\S]*\n\$ echo the build is red; exit 1\nred: exit 1 after [0-9.]+ s\nthe build is red\n/,
    );
    const patch = inputs["failed-attempt.patch"];
    assert.ok(patch !== undefined, "no failed-attempt.patch");
    assert.match(
      patch.toString("utf8"),
      /^winch: the diff of an unfinished attempt of phase 1 for item 1, against [0-9a-f]{40}\./,
    );
    // The patch puts the attempt's change, binary file and link included, on the start commit.
    const fresh = mkdtempSync(join(r.root, "apply-"));
    git(r.root, "clone", "--quiet", r.origin, fresh);
    writeFileSync(join(scratch, "attempt.patch"), patch);
    git(fresh, "apply", join(scratch, "attempt.patch"));
    assert.equal(
      readFileSync(join(fresh, "src/feature.ts"), "utf8"),
      "export const feature = 1;\n",
    );
    assert.deepEqual(
      readFileSync(join(fresh, "src/binary.bin")),
      Buffer.from("\u0000ÿbinary\u0000"),
    );
    assert.equal(readlinkSync(join(fresh, "src/link.ts")), "app.ts");
    assert.equal(existsSync(join(fresh, "src/old.ts")), false);
    assert.equal(existsSync(join(fresh, "build/agent.txt")), false);
  });

  it("puts the tree back when the agent fails, and commits only winch's own files as for any failed attempt", async () => {
    const r = reposWith(["true"]);
    const agent = phaseAgent({
      exitCode: 2,
      alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
    });
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.match(result.stdout, /^Outcome: failed \(agent-exit\)$/m);
    assert.deepEqual(status(r.work), []);
    assert.deepEqual(
      git(r.origin, "ls-tree", "-r", "--name-only", BRANCH)
        .split("\n")
        .filter((path) => path.startsWith("src/")),
      ["src/app.ts"],
    );
    const next = phaseAgent();
    await stepIn(r, next, "phase", { phase: 1 });
    assert.deepEqual(Object.keys(inputsOf(next)).sort(), [
      "failed-attempt.patch",
      "setup.yaml",
    ]);
  });

  it("puts the tree back and keeps the diff when winch is stopped while the checks run", async () => {
    const marker = join(mkdtempSync(join(scratch, "running-")), "running");
    const r = reposWith([`touch ${marker}; sleep 30`]);
    const agent = phaseAgent({
      alsoWrite: { "src/feature.ts": "export const feature = 1;\n" },
    });
    const pending = stepIn(r, agent, "phase", { phase: 1 });
    for (let tries = 0; tries < 400 && !existsSync(marker); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    process.kill(process.pid, "SIGINT");
    const result = await pending;
    assert.equal(result.code, 130, result.stderr);
    assert.match(result.stdout, /^Outcome: interrupted$/m);
    assert.deepEqual(status(r.work).sort(), OWN_UNCOMMITTED);
    const next = phaseAgent();
    await stepIn(r, next, "phase", { phase: 1 });
    assert.match(
      inputsOf(next)["failed-attempt.patch"]?.toString() ?? "",
      /it was interrupted while the checks ran[\s\S]*\+\+\+ b\/src\/feature\.ts/,
    );
  });

  it("refuses to start a step that changes code in a working tree with a person's change, and touches nothing", async () => {
    const r = reposWith(["true"]);
    writeFile(join(r.work, "notes.txt"), "a person's notes\n");
    const agent = phaseAgent();
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /the step phase changes code, so it starts only from a clean working tree, and winch\/1-add-a-greeting has changes that are not winch's: "notes\.txt"; commit, stash or remove them first/,
    );
    assert.equal(existsSync(journalOf(r.work)), false);
    assert.equal(
      readFileSync(join(r.work, "notes.txt"), "utf8"),
      "a person's notes\n",
    );
  });
});

describe("the write boundary (#41)", () => {
  it("fails a stand-in review that changed plan.md with out-of-bounds, naming plan.md, and commits nothing", async () => {
    const r = reposWith(["true"]);
    commitOnBranch(r, { [`${ITEM_DIR}/plan.md`]: completePlan() });
    const tip = originTip(r);
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      plan: "# Review\n\nDecision: approve\n",
      alsoWrite: { [`${ITEM_DIR}/plan.md`]: "# A plan the reviewer changed\n" },
    });
    const result = await stepIn(r, agent, "review", { round: 1 });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.match(
      result.stderr,
      /the agent changed a path outside the boundary of review, which may change \.winch\/items\/1-add-a-greeting\/review\.md:\n {2}"\.winch\/items\/1-add-a-greeting\/plan\.md": the step may change only/,
    );
    assert.equal(originTip(r), tip);
    assert.equal(git(r.work, "rev-parse", BRANCH), tip);
    assert.equal(
      readJournal(journalOf(r.work))[0]?.failureCause,
      "out-of-bounds",
    );
  });

  it("fails a plan that changed another file than plan.md, commits nothing and leaves both files for a person", async () => {
    const r = reposWith(null);
    const agent = standInAgent(scratch, {
      artifact: "write",
      alsoWrite: { [`${ITEM_DIR}/notes.md`]: "notes\n" },
    });
    const result = await stepIn(r, agent, "plan");
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.match(
      result.stderr,
      /"\.winch\/items\/1-add-a-greeting\/notes\.md"/,
    );
    assert.equal(originTip(r), TAKEN.get(r));
    assert.ok(existsSync(join(r.work, ITEM_DIR, "notes.md")));
    assert.ok(existsSync(join(r.work, ITEM_DIR, "plan.md")));
  });

  it("does not count a person's file that lay in the working tree before a plan as the agent's, and neither commits nor removes it", async () => {
    const r = reposWith(null);
    // Already on the item's branch at its start, so winch does not have to move the tree.
    writeFile(join(r.work, "notes.txt"), "a person's notes\n");
    writeFile(join(r.work, "src/app.ts"), "a person's edit\n");
    const result = await stepIn(
      r,
      standInAgent(scratch, { artifact: "write" }),
      "plan",
    );
    assert.equal(result.code, 0, result.stderr);
    const tree = git(r.origin, "ls-tree", "-r", "--name-only", BRANCH);
    assert.doesNotMatch(tree, /notes\.txt/);
    assert.equal(
      git(r.origin, "show", `${BRANCH}:src/app.ts`),
      "export const app = 1;",
    );
    assert.equal(
      readFileSync(join(r.work, "notes.txt"), "utf8"),
      "a person's notes\n",
    );
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "a person's edit\n",
    );
  });

  const reserved = {
    ".github/workflows/ci.yml": "on: push\n",
    ".claude/settings.json": "{}\n",
  };
  for (const [what, behaviour, named] of [
    [
      "writes under .agents/",
      { alsoWrite: { ".agents/skills/x/SKILL.md": "# x\n" } },
      ".agents/skills/x/SKILL.md",
    ],
    [
      "writes under .github/workflows/",
      { alsoWrite: { ".github/workflows/new.yml": "on: push\n" } },
      ".github/workflows/new.yml",
    ],
    [
      "renames a workflow out of its reserved place",
      { rename: { ".github/workflows/ci.yml": "ci.yml" } },
      ".github/workflows/ci.yml",
    ],
    [
      "deletes a file in a reserved place",
      { remove: [".claude/settings.json"] },
      ".claude/settings.json",
    ],
    [
      "changes the mode of a workflow",
      { chmod: { ".github/workflows/ci.yml": 0o755 } },
      ".github/workflows/ci.yml",
    ],
    [
      "puts a link to a workflow where a file was",
      { links: { "src/app.ts": "../.github/workflows/ci.yml" } },
      "src/app.ts",
    ],
    [
      "puts a link out of the repository",
      { links: { "src/out.ts": "../../outside.ts" } },
      "src/out.ts",
    ],
    [
      "puts a link where .github was",
      { remove: [".github"], links: { ".github": "src" } },
      ".github",
    ],
    [
      "writes into another item's folder",
      { alsoWrite: { ".winch/items/2-other/plan.md": "# Other\n" } },
      ".winch/items/2-other/plan.md",
    ],
    [
      "changes this item's plan",
      { alsoWrite: { [`${ITEM_DIR}/plan.md`]: "# Changed by a phase\n" } },
      `${ITEM_DIR}/plan.md`,
    ],
    [
      "writes the file of another phase",
      { alsoWrite: { [`${ITEM_DIR}/phases/2.md`]: "# Phase 2\n" } },
      `${ITEM_DIR}/phases/2.md`,
    ],
    [
      "makes a repository of its own inside",
      {
        alsoWrite: { "src/sub/x": "x\n" },
        git: [["init", "--quiet", "src/sub"]],
      },
      "src/sub",
    ],
    [
      "writes a file whose name is not UTF-8",
      { alsoWriteHex: { "7372632fff2e7473": "x\n" } },
      "src/�.ts",
    ],
  ] as const) {
    const skip =
      what === "writes a file whose name is not UTF-8" ? NON_UTF8_SKIP : false;
    it(`fails a stand-in phase that ${what} with out-of-bounds and puts the tree back`, {
      skip,
    }, async () => {
      const r = reposWith(["true"], reserved);
      const result = await stepIn(
        r,
        phaseAgent(behaviour as Partial<StandInBehaviour>),
        "phase",
        { phase: 1 },
      );
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
      assert.ok(
        result.stderr.includes(`  ${JSON.stringify(named)}: `),
        result.stderr,
      );
      assert.equal(originTip(r), TAKEN.get(r));
      assert.deepEqual(status(r.work).sort(), OWN_UNCOMMITTED);
      for (const [path, text] of Object.entries(reserved)) {
        assert.ok(lstatSync(join(r.work, path)).isFile(), path);
        assert.equal(readFileSync(join(r.work, path), "utf8"), text);
      }
      assert.equal(
        readFileSync(join(r.work, "src/app.ts"), "utf8"),
        "export const app = 1;\n",
      );
    });
  }

  it("names the paths out of bounds at the top of the next attempt's failed-attempt.patch", async () => {
    const r = reposWith(["true"]);
    await stepIn(
      r,
      phaseAgent({ alsoWrite: { ".agents/x.md": "x\n", "src/ok.ts": "ok\n" } }),
      "phase",
      { phase: 1 },
    );
    const next = phaseAgent();
    await stepIn(r, next, "phase", { phase: 1 });
    const patch = inputsOf(next)["failed-attempt.patch"]?.toString() ?? "";
    assert.match(
      patch,
      /^winch: these paths lie outside the step's boundary, and the next attempt must leave them alone:\nwinch: {3}"\.agents\/x\.md": it is in the reserved place \.agents\/$/m,
    );
    assert.equal(inputsOf(next)["checks.txt"], undefined);
  });

  it("does not hand the next attempt a file the agent or anyone put in the working tree under that name", async () => {
    const r = reposWith(["true"]);
    mkdirSync(join(r.work, ".git/winch/unfinished/1"), { recursive: true });
    // A link where winch keeps the files is not followed.
    const elsewhere = mkdtempSync(join(scratch, "elsewhere-"));
    writeFile(join(elsewhere, "checks.txt"), "forged through a link\n");
    execFileSync("ln", [
      "-s",
      elsewhere,
      join(r.work, ".git/winch/unfinished/1/phase-1"),
    ]);
    const next = phaseAgent();
    const result = await stepIn(r, next, "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(Object.keys(inputsOf(next)), ["setup.yaml"]);
    assert.equal(
      readFileSync(join(elsewhere, "checks.txt"), "utf8"),
      "forged through a link\n",
    );
  });
});

describe("the tools of a step's agent (#42)", () => {
  /** What the agent of the attempt was started with: its tools, its rules and its prompt. */
  function toolsOf(agent: StandIn) {
    const args = agent.record().args;
    const value = (flag: string) =>
      args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));
    return {
      tools: value("--tools"),
      rules: value("--allowedTools"),
      prompt: args[1] ?? "",
    };
  }

  const WITHHELD =
    /^winch step: the agent of this attempt cannot run the check .*$/gm;

  it("gives a phase's agent a shell for the setup's checks, says once which check it cannot run, and still runs that check itself", async () => {
    const r = reposWith(["true", "echo a, b", "true", "echo a, b"]);
    const agent = phaseAgent();
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    const seen = toolsOf(agent);
    assert.deepEqual(seen.tools, ["Read,Glob,Grep,Edit,Write,Bash"]);
    assert.deepEqual(seen.rules, ["Bash(true)"]);
    // The commands it may run are exactly `true`; the check it may not run is named once, after
    // them, as winch's own (review of #59, ruling 4, and round 2, finding 5).
    assert.match(
      seen.prompt,
      /^Commands you may run, each exactly as written, with nothing added, chained or piped:\n {2}true\nChecks winch runs itself after you, which you may not run: a condition one of them shows is left to winch's checks after the agent; name the check, do not mark the condition met:\n {2}echo a, b\nThe step is complete/m,
    );
    assert.equal(seen.prompt.split("echo a, b").length, 2);
    assert.deepEqual(result.stderr.match(WITHHELD), [
      'winch step: the agent of this attempt cannot run the check "echo a, b": it holds ",", which a permission rule of Claude Code reads as syntax; winch runs it itself after the agent',
    ]);
    assert.match(result.stdout, /^Check: echo a, b: green/m);
  });

  it("starts a phase whose every check no rule can carry without a shell, says so once per check, and runs the checks itself (review of #57, finding 1)", async () => {
    const r = reposWith(["echo a, b", "echo a, b"]);
    const agent = phaseAgent();
    const result = await stepIn(r, agent, "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    const seen = toolsOf(agent);
    assert.deepEqual(seen.tools, ["Read,Glob,Grep,Edit,Write"]);
    assert.deepEqual(seen.rules, []);
    assert.doesNotMatch(seen.prompt, /Commands you may run/);
    assert.deepEqual(result.stderr.match(WITHHELD), [
      'winch step: the agent of this attempt cannot run the check "echo a, b": it holds ",", which a permission rule of Claude Code reads as syntax; winch runs it itself after the agent',
    ]);
    assert.match(result.stdout, /^Check: echo a, b: green/m);
  });

  it("gives a review's agent the shell of a phase, and says that winch does not run a check it cannot run", async () => {
    const r = reposWith(["npm test", "ls *.ts"]);
    commitOnBranch(r, { [`${ITEM_DIR}/plan.md`]: completePlan() });
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      plan: "# Review\n\nDecision: approve\n",
    });
    const result = await stepIn(r, agent, "review", { round: 1 });
    assert.equal(result.code, 0, result.stderr);
    const seen = toolsOf(agent);
    assert.deepEqual(seen.tools, ["Read,Glob,Grep,Edit,Write,Bash"]);
    assert.deepEqual(seen.rules, ["Bash(npm test)"]);
    assert.deepEqual(result.stderr.match(WITHHELD), [
      'winch step: the agent of this attempt cannot run the check "ls *.ts": it holds "*", which a permission rule of Claude Code reads as syntax',
    ]);
    assert.doesNotMatch(result.stdout, /^Check: /m);
  });

  it("gives a review's agent no shell when the setup lists no checks", async () => {
    const r = reposWith(null);
    commitOnBranch(r, { [`${ITEM_DIR}/plan.md`]: completePlan() });
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      plan: "# Review\n\nDecision: approve\n",
    });
    const result = await stepIn(r, agent, "review", { round: 1 });
    assert.equal(result.code, 0, result.stderr);
    const seen = toolsOf(agent);
    assert.deepEqual(seen.tools, ["Read,Glob,Grep,Edit,Write"]);
    assert.deepEqual(seen.rules, []);
    assert.doesNotMatch(seen.prompt, /Commands you may run/);
    assert.equal(result.stderr.match(WITHHELD), null);
  });

  it("gives a plan review's agent no shell, and says nothing of the checks, whatever the setup lists", async () => {
    const r = reposWith(["npm test", "echo a, b"]);
    commitOnBranch(r, { [`${ITEM_DIR}/plan.md`]: completePlan() });
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "plan-review.md",
      plan: "# Plan review\n\nVerdict: approve\n\n## Findings\n\nnone\n",
    });
    const result = await stepIn(r, agent, "plan-review", { round: 1 });
    assert.equal(result.code, 0, result.stderr);
    const seen = toolsOf(agent);
    assert.deepEqual(seen.tools, ["Read,Glob,Grep,Edit,Write"]);
    assert.deepEqual(seen.rules, []);
    assert.doesNotMatch(seen.prompt, /Commands you may run/);
    assert.equal(result.stderr.match(WITHHELD), null);
  });

  it("gives a plan's agent no shell, and says nothing of the checks, whatever the setup lists", async () => {
    const r = reposWith(["npm test", "echo a, b"]);
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await stepIn(r, agent, "plan");
    assert.equal(result.code, 0, result.stderr);
    const seen = toolsOf(agent);
    assert.deepEqual(seen.tools, ["Read,Glob,Grep,Edit,Write"]);
    assert.deepEqual(seen.rules, []);
    assert.doesNotMatch(seen.prompt, /Commands you may run/);
    assert.equal(result.stderr.match(WITHHELD), null);
  });
});
