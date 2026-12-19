import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type HandedFiles,
  type HandOver,
  TemporaryDirs,
} from "../src/inputs.ts";
import {
  ClaudeLauncher,
  OPENROUTER_SUBSCRIPTION_REFUSAL,
} from "../src/launch/claude.ts";
import { run } from "../src/main.ts";
import { readJournal } from "../src/metrics.ts";
import { emptyRecord, RECORD_FILE, serializeRecord } from "../src/record.ts";
import { loadSetup, SETUP_PATH } from "../src/setup.ts";
import {
  type AttemptOptions,
  parseGitHubUrl,
  runStep,
  skillCopy,
} from "../src/step.ts";
import { STEPS, type StepDefinition, stepInputs } from "../src/steps.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { gitHubServer } from "./helpers/github-server.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  allowing,
  MAIN_SETUP,
  OPENROUTER_ON_CI,
  OPENROUTER_SUBSCRIPTION,
} from "./helpers/setups.ts";
import {
  completePlan,
  REPORTED_RESULT,
  type StandIn,
  type StandInBehaviour,
  type StandInRecord,
  standInAgent,
  withNoVision,
} from "./helpers/standin-agent.ts";
import {
  ACTOR,
  BRANCH,
  DESCRIPTION,
  envWith,
  FaultyTracker,
  githubOrigin,
  ITEM_DIR,
  journalLines,
  journalOf,
  seedBranch,
  step,
  TITLE,
  takenRequirements,
  trackerWith,
  winch,
} from "./helpers/step-run.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "winch-step-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const SKILL = readFileSync(join(root, "skills/winch-plan/SKILL.md"), "utf8");

// Every setup here lets the person who set the run signal in trackerWith start runs on CI.
function reposWith(setup = MAIN_SETUP, branch?: string): Repos {
  const r = makeRepos({ [SETUP_PATH]: allowing(setup, [ACTOR]) }, branch);
  repos.push(r);
  return r;
}

async function runWith(
  behaviour: StandInBehaviour,
  prepare?: (repos: Repos) => void,
) {
  const r = reposWith();
  const { work } = r;
  prepare?.(r);
  const agent = standInAgent(scratch, behaviour);
  const result = await step(work, envWith(agent.bin));
  return { work, agent, result };
}

describe("winch step with a stand-in agent", () => {
  it("completes when the agent writes the artifact, with two journal entries and the reported cost", async () => {
    const { work, result } = await runWith({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Outcome: completed$/m);
    assert.match(result.stdout, /^Cost: \$0\.0123 \(reported\)$/m);

    const lines = journalLines(work);
    assert.deepEqual(
      lines.map((l) => l.kind),
      ["start", "end"],
    );
    assert.equal(lines[0]?.attemptId, lines[1]?.attemptId);
    // Review of #11, finding 3: the end carries the item too, so a lost start loses no cost.
    assert.equal(lines[0]?.item, "1");
    assert.equal(lines[1]?.item, "1");
    const [attempt] = readJournal(journalOf(work));
    assert.equal(attempt?.outcome, "completed");
    assert.equal(attempt?.costUsd, 0.0123);
    assert.equal(attempt?.costSource, "reported");
    assert.deepEqual(attempt?.tokens, {
      input: 1200,
      output: 340,
      cacheRead: 5000,
      cacheWrite: 800,
    });
    assert.equal(attempt?.item, "1");
    assert.equal(attempt?.step, "plan");
    assert.equal(attempt?.profile, "opus-sub");
    assert.equal(attempt?.model, "claude-opus-5-5");
    assert.equal(attempt?.effort, "high");
    assert.equal(attempt?.place, "local");
    assert.equal(attempt?.setupVersion, git(work, "rev-parse", "origin/main"));
    // The attempt started on the new item branch, at the take's commit on top of the one the
    // setup was read from.
    assert.equal(attempt?.commit, git(work, "rev-parse", `${BRANCH}~2`));
    assert.equal(
      git(work, "rev-parse", `${BRANCH}~3`),
      git(work, "rev-parse", "origin/main"),
    );
    assert.match(
      attempt?.skillVersion ?? "",
      /^winch-plan@sha256:[0-9a-f]{12}$/,
    );

    assert.equal(
      readFileSync(join(work, ITEM_DIR, "requirements.md"), "utf8"),
      takenRequirements(),
    );
    assert.ok(existsSync(join(work, ITEM_DIR, "plan.md")));
  });

  it("starts claude headless with the skill, the item folder and the scope, and hands it no tracker token", async () => {
    const { work, agent } = await runWith({ artifact: "write" });
    const seen = agent.record();
    assert.equal(seen.cwd, work);
    assert.equal(seen.skill, SKILL);
    assert.match(seen.requirements, /^# Add a greeting$/m);

    const skillFile = seen.env.WINCH_SKILL_FILE ?? "";
    const skillDir = dirname(dirname(skillFile));
    const inputDir = seen.env.WINCH_INPUT_DIR ?? "";
    assert.match(basename(inputDir), /^winch-input-/);
    const [flag, prompt, ...rest] = seen.args;
    assert.equal(flag, "-p");
    assert.match(prompt ?? "", /winch step "plan" for item 1\. Scope: item\./);
    assert.ok(prompt?.includes(skillFile));
    assert.ok(prompt?.includes(`${ITEM_DIR}/requirements.md`));
    assert.deepEqual(rest, [
      "--output-format",
      "json",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "Read,Glob,Grep,Edit,Write",
      "--add-dir",
      skillDir,
      inputDir,
    ]);
    assert.equal(seen.env.WINCH_STEP, "plan");
    assert.equal(seen.env.WINCH_ITEM, "1");
    assert.equal(seen.env.WINCH_ITEM_DIR, join(work, ITEM_DIR));
    assert.equal(seen.env.WINCH_SCOPE, "item");
    // plan has neither a phase nor a round: the variables are left out, not empty.
    assert.ok(!seen.envNames.includes("WINCH_PHASE"));
    assert.ok(!seen.envNames.includes("WINCH_ROUND"));
    assert.deepEqual(
      seen.envNames.filter((name) => name.startsWith("WINCH_")),
      [
        "WINCH_INPUT_DIR",
        "WINCH_ITEM",
        "WINCH_ITEM_DIR",
        "WINCH_SCOPE",
        "WINCH_SKILL_FILE",
        "WINCH_STEP",
      ],
    );
    for (const hidden of [
      "GITHUB_TOKEN",
      "ANTHROPIC_API_KEY",
      "GIT_CONFIG_GLOBAL",
    ]) {
      assert.ok(!seen.envNames.includes(hidden), `${hidden} reached the agent`);
    }
    // The skill copy and the input directory live only for the attempt.
    assert.equal(existsSync(skillDir), false);
    assert.equal(existsSync(inputDir), false);
  });

  for (const [name, behaviour, cause] of [
    ["no artifact", { artifact: "none" }, "no-artifact"],
    ["an empty artifact", { artifact: "empty" }, "empty-artifact"],
    [
      "a non-zero exit",
      { artifact: "write", exitCode: 3, stderr: "boom\n" },
      "agent-exit",
    ],
    [
      "a directory in place of the artifact",
      { artifact: "directory" },
      "wrong-artifact",
    ],
    [
      "an error the agent reports",
      {
        artifact: "write",
        output: {
          ...REPORTED_RESULT,
          is_error: true,
          subtype: "error_max_turns",
        },
      },
      "agent-error",
    ],
  ] as const) {
    it(`fails with ${cause} on ${name}, and the journal still shows the attempt`, async () => {
      const { work, agent, result } = await runWith(
        behaviour as StandInBehaviour,
      );
      // A failed attempt removes its skill copy and its input directory too.
      const { env } = agent.record();
      assert.equal(existsSync(env.WINCH_INPUT_DIR ?? ""), false);
      assert.equal(
        existsSync(dirname(dirname(env.WINCH_SKILL_FILE ?? ""))),
        false,
      );
      assert.equal(result.code, 1);
      assert.match(
        result.stdout,
        new RegExp(`^Outcome: failed \\(${cause}\\)$`, "m"),
      );
      assert.match(result.stderr, /^winch step: /);
      assert.deepEqual(
        journalLines(work).map((l) => [l.kind, l.item]),
        [
          ["start", "1"],
          ["end", "1"],
        ],
      );
      const [attempt] = readJournal(journalOf(work));
      assert.equal(attempt?.outcome, "failed");
      assert.equal(attempt?.failureCause, cause);
      assert.equal(attempt?.costSource, "reported");
    });
  }

  it("does not take an artifact left by an earlier run for this one", async () => {
    const { work, result } = await runWith({ artifact: "none" }, (r) =>
      seedBranch(r, { [`${ITEM_DIR}/plan.md`]: "# Old plan\n" }),
    );
    assert.equal(result.code, 1);
    assert.equal(
      readJournal(journalOf(work))[0]?.failureCause,
      "stale-artifact",
    );
  });

  it("stores the counts and the cost the agent did not report as null, never 0", async () => {
    const { work, result } = await runWith({
      artifact: "write",
      output: {
        type: "result",
        subtype: "success",
        is_error: false,
        usage: { input_tokens: 10 },
      },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Cost: unknown$/m);
    const [attempt] = readJournal(journalOf(work));
    assert.deepEqual(attempt?.tokens, {
      input: 10,
      output: null,
      cacheRead: null,
      cacheWrite: null,
    });
    assert.equal(attempt?.costUsd, null);
    assert.equal(attempt?.costSource, "unknown");
  });

  it("completes with unknown tokens and cost when the agent prints no result", async () => {
    const { work, result } = await runWith({ artifact: "write", output: null });
    assert.equal(result.code, 0, result.stderr);
    const [attempt] = readJournal(journalOf(work));
    assert.equal(attempt?.tokens, null);
    assert.equal(attempt?.costSource, "unknown");
  });

  it("passes a secret account's variable to the agent on CI", async () => {
    const { work } = reposWith();
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await step(
      work,
      envWith(agent.bin, { CI: "true", ANTHROPIC_API_KEY: "test-api-key" }),
    );
    assert.equal(result.code, 0, result.stderr);
    const seen = agent.record();
    assert.equal(seen.env.ANTHROPIC_API_KEY, "test-api-key");
    assert.ok(!seen.envNames.includes("CI"));
    assert.equal(readJournal(journalOf(work))[0]?.place, "ci");
    assert.equal(readJournal(journalOf(work))[0]?.profile, "opus-api");
  });

  it("starts no attempt when the account cannot start, the item is closed or the step is unknown", async () => {
    const { work } = reposWith();
    const agent = standInAgent(scratch, { artifact: "write" });

    const noKey = await step(
      work,
      envWith(agent.bin, { CI: "true", ANTHROPIC_API_KEY: "" }),
    );
    assert.equal(noKey.code, 1);
    assert.match(noKey.stderr, /ANTHROPIC_API_KEY is not set or is empty/);

    const closed = await step(work, envWith(agent.bin), () =>
      trackerWith(true),
    );
    assert.equal(closed.code, 1);
    assert.match(closed.stderr, /item 1 is closed/);

    const unknown = await step(work, envWith(agent.bin), undefined, [
      "step",
      "no-such-step",
      "1",
    ]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /unknown step "no-such-step"/);

    // plan-review (#40), review (#45) and fix (#46) are registered, but their round comes from
    // winch run.
    for (const name of ["plan-review", "review", "fix"]) {
      const review = await step(work, envWith(agent.bin), undefined, [
        "step",
        name,
        "1",
      ]);
      assert.equal(review.code, 2);
      assert.match(
        review.stderr,
        new RegExp(
          `the step ${name} needs its round as a whole number from 1, and none was given: winch run gives it`,
        ),
      );
    }

    assert.equal(existsSync(journalOf(work)), false);
  });

  it("starts no attempt for a provider name the launch adapters only inherit (#17)", async () => {
    const { work } = reposWith(
      MAIN_SETUP.replace(
        "opus-sub:  { provider: claude,",
        "opus-sub:  { provider: toString,",
      ),
    );
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await step(work, envWith(agent.bin));
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      'winch step: profile "opus-sub" uses provider toString, which has no launch adapter\n',
    );
    assert.equal(existsSync(journalOf(work)), false);
  });

  it("starts no attempt for an account whose variable is only an inherited name (review of #19, finding 1)", async () => {
    const { work } = reposWith(
      MAIN_SETUP.replace("secret:ANTHROPIC_API_KEY", "secret:toString"),
    );
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await step(work, envWith(agent.bin, { CI: "true" }));
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      'winch step: profile "opus-api" (secret:toString) cannot start: the environment variable toString is not set or is empty\n',
    );
    assert.equal(existsSync(journalOf(work)), false);
  });

  it("removes a skill copy that cannot be completed with the attempt's other directories (#17, #36)", () => {
    const parent = mkdtempSync(join(scratch, "skill-parent-"));
    const dirs = new TemporaryDirs(parent);
    // A skill name with a directory in it cannot be created inside the copy's directory.
    assert.throws(() => skillCopy(dirs, "missing/winch-plan", SKILL), /ENOENT/);
    const { skillDir, skillFile } = skillCopy(dirs, "winch-plan", SKILL);
    assert.equal(readFileSync(skillFile, "utf8"), SKILL);
    assert.equal(readdirSync(parent).length, 2);
    assert.ok(readdirSync(parent).includes(basename(skillDir)));
    assert.deepEqual(dirs.removeAll(), []);
    assert.deepEqual(readdirSync(parent), []);
  });

  it("records a launch failure when the agent command cannot be found", async () => {
    const { work } = reposWith();
    // The stand-in satisfies the account check; the launcher is told to start another command.
    const agent = standInAgent(scratch, { artifact: "write" });
    let stderr = "";
    const result = await run(
      ["step", "plan", "1"],
      {
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
        },
      },
      {
        cwd: work,
        env: envWith(agent.bin),
        tracker: () => trackerWith(),
        host: () => new MemoryHost(),
        launchers: {
          claude: new ClaudeLauncher({ command: "winch-no-such-agent" }),
        },
      },
    );
    assert.equal(result, 1, stderr);
    assert.match(stderr, /winch-no-such-agent is not on PATH/);
    assert.deepEqual(
      journalLines(work).map((l) => l.kind),
      ["start", "end"],
      stderr,
    );
    assert.throws(() => agent.record(), /ENOENT/);
    assert.equal(
      readJournal(journalOf(work))[0]?.failureCause,
      "launch-failed",
    );
  });
});

describe("winch step with an openrouter profile (#22)", () => {
  // What winch's own environment may hold; none of it may decide the agent's route.
  const routing = {
    ANTHROPIC_BASE_URL: "https://elsewhere.invalid",
    ANTHROPIC_AUTH_TOKEN: "test-winch-auth-token",
    ANTHROPIC_API_KEY: "test-winch-api-key",
    CLAUDE_CODE_OAUTH_TOKEN: "test-winch-oauth-token",
    ANTHROPIC_CUSTOM_HEADERS: "X-Test: 1",
    ANTHROPIC_MODEL: "test-model",
    CLAUDE_CODE_USE_BEDROCK: "1",
  };

  async function openRouterStep(extra: Record<string, string>) {
    const { work } = reposWith(OPENROUTER_ON_CI);
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await step(
      work,
      envWith(agent.bin, {
        CI: "true",
        OPENROUTER_API_KEY: "test-openrouter-key",
        ...extra,
      }),
    );
    assert.equal(result.code, 0, result.stderr);
    return { work, seen: agent.record() };
  }

  function assertOpenRouterRoute(seen: StandInRecord): void {
    assert.equal(seen.env.ANTHROPIC_BASE_URL, "https://openrouter.ai/api");
    assert.equal(seen.env.ANTHROPIC_AUTH_TOKEN, "test-openrouter-key");
    assert.equal(seen.env.ANTHROPIC_API_KEY, "");
    assert.ok(!seen.envNames.includes("OPENROUTER_API_KEY"));
    assert.deepEqual(
      seen.envNames.filter((name) => /^(ANTHROPIC_|CLAUDE_CODE_)/.test(name)),
      ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"],
    );
  }

  it("starts the agent with OpenRouter's base URL, the key as ANTHROPIC_AUTH_TOKEN and an empty ANTHROPIC_API_KEY", async () => {
    const { work, seen } = await openRouterStep({});
    assertOpenRouterRoute(seen);
    // The same process as for claude: the model as written, the same lockdown.
    const at = seen.args.indexOf("--model");
    assert.equal(seen.args[at + 1], "anthropic/claude-haiku-5.5");
    assert.ok(seen.args.includes("--restricted"));
    const [attempt] = readJournal(journalOf(work));
    assert.equal(attempt?.profile, "or-review");
    assert.equal(attempt?.outcome, "completed");
    assert.equal(attempt?.costUsd, 0.0123);
    assert.equal(attempt?.costSource, "reported");
  });

  it("keeps those values whatever winch's environment says about the route", async () => {
    const { seen } = await openRouterStep(routing);
    assertOpenRouterRoute(seen);
  });

  it("hands an agent of a claude profile none of the route variables of winch's environment", async () => {
    for (const [setup, extra, credential] of [
      [MAIN_SETUP, {}, null],
      [MAIN_SETUP, { CI: "true" }, "ANTHROPIC_API_KEY"],
    ] as const) {
      const { work } = reposWith(setup);
      const agent = standInAgent(scratch, { artifact: "write" });
      const result = await step(
        work,
        envWith(agent.bin, { ...routing, ...extra }),
      );
      assert.equal(result.code, 0, result.stderr);
      const seen = agent.record();
      assert.ok(!seen.envNames.includes("ANTHROPIC_BASE_URL"));
      assert.deepEqual(
        seen.envNames.filter((name) => /^(ANTHROPIC_|CLAUDE_CODE_)/.test(name)),
        credential === null ? [] : [credential],
      );
      if (credential !== null) {
        assert.equal(seen.env[credential], routing.ANTHROPIC_API_KEY);
      }
    }
  });

  it("refuses a subscription locally and on CI with the adapter's reason, before any attempt", async () => {
    const places: Array<Record<string, string>> = [{}, { CI: "true" }];
    for (const extra of places) {
      const { work } = reposWith(OPENROUTER_SUBSCRIPTION);
      const agent = standInAgent(scratch, { artifact: "write" });
      const result = await step(work, envWith(agent.bin, extra));
      assert.equal(result.code, 1);
      assert.equal(
        result.stderr,
        `winch step: profile "or-sub" (subscription) cannot start: ${OPENROUTER_SUBSCRIPTION_REFUSAL}\n`,
      );
      assert.equal(existsSync(journalOf(work)), false);
      assert.throws(() => agent.record(), /ENOENT/);
    }
  });
});

describe("winch check and winch step take their launch adapters from one table (#22)", () => {
  // Each case runs both commands with the default adapters, in a repository of its own.
  const cases: Array<{
    name: string;
    setup: string;
    env: Record<string, string>;
    reason: string | null;
  }> = [
    {
      name: "claude",
      setup: MAIN_SETUP,
      // winch check also answers for or-review, the profile of review on CI (#21).
      env: { CI: "true", OPENROUTER_API_KEY: "test-openrouter-key" },
      reason: null,
    },
    {
      name: "openrouter",
      setup: OPENROUTER_ON_CI,
      env: { CI: "true", OPENROUTER_API_KEY: "test-openrouter-key" },
      reason: null,
    },
    {
      name: "openrouter without its key",
      setup: OPENROUTER_ON_CI,
      env: { CI: "true" },
      reason:
        "the environment variable OPENROUTER_API_KEY is not set or is empty",
    },
    {
      name: "openrouter with a subscription",
      setup: OPENROUTER_SUBSCRIPTION,
      env: {},
      reason: OPENROUTER_SUBSCRIPTION_REFUSAL,
    },
    {
      name: "codex, which has no launch adapter",
      setup: MAIN_SETUP.replace("ci: opus-api }", "ci: cx-review }"),
      env: {
        CI: "true",
        OPENAI_API_KEY: "test-openai-key",
        // So that the one reason is the default's, not or-review's (#21).
        OPENROUTER_API_KEY: "test-openrouter-key",
      },
      reason:
        'profile "cx-review" uses provider codex, which has no launch adapter',
    },
  ];
  for (const { name, setup, env: extra, reason } of cases) {
    it(`agree for ${name}`, async () => {
      const { work } = reposWith(setup);
      const agent = standInAgent(scratch, { artifact: "write" });
      const env = envWith(agent.bin, extra);
      const checked = await winch(["check"], { cwd: work, env });
      const stepped = await step(work, env);
      if (reason === null) {
        assert.equal(checked.code, 0, checked.stderr);
        assert.equal(stepped.code, 0, stepped.stderr);
        assert.match(stepped.stdout, /^Outcome: completed$/m);
        return;
      }
      assert.equal(checked.code, 1);
      assert.equal(checked.stderr, `winch check: ${reason}\n`);
      assert.equal(stepped.code, 1);
      assert.match(stepped.stderr, /^winch step: /);
      assert.ok(stepped.stderr.endsWith(`${reason}\n`), stepped.stderr);
      assert.equal(existsSync(journalOf(work)), false);
    });
  }
});

describe("winch step: two item references that share a folder (review of #14, finding 6)", () => {
  // The GitHub adapter takes numbers only; this tracker also answers for PROJ, whose folder
  // and branch prefix `PROJ-` the folder of PROJ-1 also starts with.
  class PrefixTracker extends FaultyTracker {
    override async read(ref: string) {
      return ref === "PROJ"
        ? { ...(await super.read("PROJ-1")), ref: "PROJ" }
        : super.read(ref);
    }
  }

  it("refuses the second item on the first one's branch by the record, before any write or attempt", async () => {
    const { work } = reposWith();
    const agent = standInAgent(scratch, { artifact: "write" });
    const tracker = new PrefixTracker({
      signals: {
        ready: { label: "winch:ready" },
        run: { label: "winch:run" },
        "needs-human": { label: "winch:needs-human" },
      },
      refPrefix: "PROJ",
      bodyFormat: "markdown",
      actor: "winch",
      openStatus: "open",
      closedStatus: "closed",
    });
    tracker.addItem({ title: TITLE, description: DESCRIPTION });
    tracker.setSignalBy("PROJ-1", "ready", "alice", "2026-12-01T10:00:00.000Z");
    const host = new MemoryHost();
    const first = await step(
      work,
      envWith(agent.bin),
      () => tracker,
      ["step", "plan", "PROJ-1"],
      () => host,
    );
    assert.equal(first.code, 0, first.stderr);
    const folder = ".winch/items/PROJ-1-add-a-greeting";
    const requirements = readFileSync(
      join(work, folder, "requirements.md"),
      "utf8",
    );
    const journal = readFileSync(journalOf(work), "utf8");

    const second = await step(
      work,
      envWith(agent.bin),
      () => tracker,
      ["step", "plan", "PROJ"],
      () => host,
    );
    assert.equal(second.code, 1);
    assert.equal(
      second.stderr,
      `winch step: the execution record ${folder}/execution-record.json belongs to item PROJ-1, not PROJ\n`,
    );
    assert.equal(
      readFileSync(join(work, folder, "requirements.md"), "utf8"),
      requirements,
    );
    assert.equal(readFileSync(journalOf(work), "utf8"), journal);
  });
});

describe("winch step reads the setup from the remote", () => {
  it("ignores a remote-tracking ref moved in the clone and refreshes it", async () => {
    const { origin, work } = reposWith();
    const remoteMain = git(origin, "rev-parse", "main");

    // What an agent in the same clone could do: commit looser rules and point origin/main at them.
    git(work, "switch", "--quiet", "-c", "loose");
    writeFile(
      join(work, SETUP_PATH),
      MAIN_SETUP.replace(
        "allowed: { local: [opus-sub]",
        "allowed: { local: [opus-sub, cheap]",
      )
        .replace("default: { local: opus-sub", "default: { local: cheap")
        .replace(
          "profiles:\n",
          "profiles:\n  cheap: { provider: claude, model: claude-haiku-5-5, account: subscription }\n",
        ),
    );
    git(work, "commit", "--quiet", "-am", "Loosen");
    git(work, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(work, "switch", "--quiet", "main");
    assert.equal(loadSetup(work, { env: gitEnv }).setup.default.local, "cheap");

    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await step(work, envWith(agent.bin));
    assert.equal(result.code, 0, result.stderr);
    const [attempt] = readJournal(journalOf(work));
    assert.equal(attempt?.profile, "opus-sub");
    assert.equal(attempt?.model, "claude-opus-5-5");
    assert.equal(attempt?.setupVersion, remoteMain);
    assert.ok(agent.record().args.includes("claude-opus-5-5"));
    assert.equal(git(work, "rev-parse", "origin/main"), remoteMain);
  });

  it("asks the remote for its default branch when the clone has not recorded it", async () => {
    const { origin, work } = reposWith(MAIN_SETUP, "trunk");
    git(work, "remote", "set-head", "origin", "--delete");
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await step(work, envWith(agent.bin));
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /from origin\/trunk at /);
    assert.equal(
      readJournal(journalOf(work))[0]?.setupVersion,
      git(origin, "rev-parse", "trunk"),
    );
    assert.equal(
      git(work, "symbolic-ref", "refs/remotes/origin/HEAD"),
      "refs/remotes/origin/trunk",
    );
  });

  it("fails with git's reason when the remote cannot be asked, and does not fall back", async () => {
    const { work } = reposWith();
    git(
      work,
      "remote",
      "set-url",
      "origin",
      join(scratch, "no-such-remote.git"),
    );
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await step(work, envWith(agent.bin));
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /^winch step: cannot ask origin for its default branch: .*does not appear to be a git repository/,
    );
    assert.equal(existsSync(journalOf(work)), false);
  });
});

describe("winch step with the GitHub adapter", () => {
  it("takes the repository from a GitHub remote URL and never from another host", () => {
    for (const url of [
      "https://github.com/acme/widgets.git",
      "https://x-access-token:abc@github.com/acme/widgets",
      "git@github.com:acme/widgets.git",
      "ssh://git@github.com/acme/widgets",
    ]) {
      assert.deepEqual(
        parseGitHubUrl(url),
        { owner: "acme", repo: "widgets" },
        url,
      );
    }
    assert.equal(parseGitHubUrl("https://gitlab.com/acme/widgets.git"), null);
    assert.equal(parseGitHubUrl("/srv/git/widgets.git"), null);
    assert.deepEqual(
      parseGitHubUrl(
        "https://ghe.example.com/acme/widgets.git",
        "ghe.example.com",
      ),
      { owner: "acme", repo: "widgets" },
    );
  });
});

describe("winch step: the completion rule (review of #14, finding 5)", () => {
  for (const [name, artifact, cause] of [
    [
      "an item folder replaced by a symlink to a folder outside",
      "symlink-item-folder",
      "wrong-artifact",
    ],
    [
      "a .winch replaced by a symlink to a copy outside",
      "symlink-winch",
      "wrong-artifact",
    ],
    [
      "an item folder replaced by a symlink to another item folder",
      "symlink-sibling",
      "wrong-artifact",
    ],
    ["a hard link to a file outside", "hard-link", "wrong-artifact"],
    ["a file of NUL bytes", "nul-bytes", "wrong-artifact"],
  ] as const) {
    it(`rejects ${name} with ${cause}`, async () => {
      const { work, result } = await runWith({ artifact });
      assert.equal(result.code, 1, result.stdout);
      assert.match(
        result.stdout,
        new RegExp(`^Outcome: failed \\(${cause}\\)$`, "m"),
      );
      assert.equal(readJournal(journalOf(work))[0]?.failureCause, cause);
    });
  }

  it("rejects an old artifact the agent only touched as stale-artifact", async () => {
    const { work, result } = await runWith({ artifact: "touch" }, (r) =>
      seedBranch(r, { [`${ITEM_DIR}/plan.md`]: "# Old plan\n" }),
    );
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /same content as before this attempt/);
    assert.equal(
      readJournal(journalOf(work))[0]?.failureCause,
      "stale-artifact",
    );
  });

  it("accepts a rewritten artifact with new content over an old one", async () => {
    const { work, result } = await runWith({ artifact: "write" }, (r) =>
      seedBranch(r, { [`${ITEM_DIR}/plan.md`]: "# Old plan\n" }),
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(readJournal(journalOf(work))[0]?.outcome, "completed");
  });
});

describe("winch step: interrupted (review of #14, finding 4; #15, findings 1 and 2)", () => {
  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ] as const) {
    it(`on ${signal} stops the agent and what it started, removes the skill copy and leaves an interrupted attempt`, async () => {
      const r = reposWith();
      const { work } = r;
      githubOrigin(r);
      const agent = standInAgent(scratch, {
        artifact: "write",
        spawnChild: true,
        hangMs: 30_000,
      });
      const github = await gitHubServer({ title: TITLE, body: DESCRIPTION });
      const { apiUrl } = github;
      // winch's own temporary directory, so what the attempt leaves there can be seen.
      const temporary = mkdtempSync(join(scratch, "tmpdir-"));
      let winch: ChildProcess | undefined;
      let seen: StandInRecord | null = null;
      try {
        winch = spawn(
          process.execPath,
          [join(root, "src/cli.ts"), "step", "plan", "1"],
          {
            cwd: work,
            env: {
              ...envWith(agent.bin),
              GITHUB_REPOSITORY: "acme/widgets",
              GITHUB_API_URL: apiUrl,
              TMPDIR: temporary,
            },
          },
        );
        let stdout = "";
        let stderr = "";
        winch.stdout?.on("data", (chunk) => {
          stdout += chunk;
        });
        winch.stderr?.on("data", (chunk) => {
          stderr += chunk;
        });
        const running = winch;
        const exited = new Promise<number | null>((resolve) =>
          running.on("close", (exitCode) => resolve(exitCode)),
        );
        seen = await waitForRecord(agent);
        assert.ok(seen.childPid !== null);
        assert.equal(processEnded(seen.pid), false);

        winch.kill(signal);
        assert.equal(await within("winch to exit", exited), code, stderr);
        assert.match(stdout, /^Outcome: interrupted$/m);
        assert.match(stderr, new RegExp(`stopped by ${signal}`));
        const { pid, childPid } = seen;
        await waitFor("the agent to end", () => processEnded(pid));
        await waitFor("the agent's own process to end", () =>
          processEnded(childPid ?? 0),
        );
        assert.equal(
          existsSync(dirname(dirname(seen.env.WINCH_SKILL_FILE ?? ""))),
          false,
        );
        assert.equal(existsSync(seen.env.WINCH_INPUT_DIR ?? ""), false);
        assert.deepEqual(readdirSync(temporary), []);
        assert.deepEqual(
          journalLines(work).map((l) => l.kind),
          ["start"],
        );
        assert.equal(readJournal(journalOf(work))[0]?.outcome, "interrupted");
        assert.equal(existsSync(join(work, ITEM_DIR, "plan.md")), false);
        // An interrupted attempt publishes nothing: origin's branch holds the take that came
        // before it and nothing more, and nothing was written to GitHub.
        assert.equal(
          git(r.origin, "log", "--format=%s", `main..${BRANCH}`),
          "Take item 1",
        );
        assert.deepEqual(
          github.requests.filter((request) => !request.startsWith("GET ")),
          [],
        );
      } finally {
        // A failed assertion must not leave winch or the agent running past the suite.
        if (
          winch !== undefined &&
          winch.exitCode === null &&
          winch.signalCode === null
        ) {
          winch.kill("SIGKILL");
        }
        if (seen === null) {
          try {
            seen = agent.record();
          } catch {}
        }
        if (seen !== null) {
          try {
            process.kill(-seen.pid, "SIGKILL");
          } catch {}
        }
        // winch killed this way cannot remove its temporary directories itself.
        rmSync(temporary, { recursive: true, force: true });
        await github.close();
      }
    });
  }
});

describe("winch step: what the agent leaves behind (review of #15, finding 3)", () => {
  it("stops every process the agent started when the agent ends, so none can replace the artifact afterwards", async () => {
    const { work, agent, result } = await runWith({
      artifact: "write",
      leaveBehindMs: 1500,
    });
    assert.equal(result.code, 0, result.stderr);
    const { leftPid } = agent.record();
    assert.ok(leftPid !== null);
    await waitFor("the process left behind to end", () =>
      processEnded(leftPid),
    );
    // Past the moment the process would have acted.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(existsSync(agent.leftBehindMarker), false);
    assert.ok(lstatSync(join(work, ITEM_DIR, "plan.md")).isFile());
  });
});

describe("winch step: winch's own git calls (review of #14, finding 2)", () => {
  it("run no hook the clone holds and hand no secret to what the clone's configuration runs", async () => {
    const { work } = reposWith();
    const probe = mkdtempSync(join(scratch, "probe-"));
    const hookLog = join(probe, "hooks.log");
    const hook = `#!/bin/sh\nprintf '%s ran:' "$(basename "$0")" >> '${hookLog}'\nenv | sed 's/=.*//' | tr '\\n' ' ' >> '${hookLog}'\necho >> '${hookLog}'\n`;
    // What an agent could have left in an earlier step.
    for (const name of [
      "reference-transaction",
      "post-checkout",
      "pre-auto-gc",
      "fsmonitor-watchman",
    ]) {
      const path = join(work, ".git/hooks", name);
      writeFile(path, hook);
      chmodSync(path, 0o755);
    }
    const uploadPackLog = join(probe, "upload-pack.log");
    const uploadPack = join(probe, "upload-pack");
    writeFile(
      uploadPack,
      `#!/bin/sh\nenv | sed 's/=.*//' > '${uploadPackLog}'\nexec git-upload-pack "$@"\n`,
    );
    chmodSync(uploadPack, 0o755);
    git(work, "config", "remote.origin.uploadpack", uploadPack);
    // The push runs the receiving side the same way.
    const receivePackLog = join(probe, "receive-pack.log");
    const receivePack = join(probe, "receive-pack");
    writeFile(
      receivePack,
      `#!/bin/sh\nenv | sed 's/=.*//' > '${receivePackLog}'\nexec git-receive-pack "$@"\n`,
    );
    chmodSync(receivePack, 0o755);
    git(work, "config", "remote.origin.receivepack", receivePack);

    const agent = standInAgent(scratch, { artifact: "write" });
    const secrets = {
      GH_TOKEN: "test-gh-token",
      OPENROUTER_API_KEY: "test-openrouter-key",
      CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token",
      GIT_SECRET_TOKEN: "test-git-secret",
    };
    const result = await step(work, envWith(agent.bin, secrets));
    assert.equal(result.code, 0, result.stderr);

    assert.equal(existsSync(hookLog), false, "a hook of the clone ran");
    for (const log of [uploadPackLog, receivePackLog]) {
      const seen = readFileSync(log, "utf8").trim().split("\n");
      assert.ok(seen.includes("PATH"), seen.join(" "));
      for (const name of [
        "GITHUB_TOKEN",
        "ANTHROPIC_API_KEY",
        ...Object.keys(secrets),
      ]) {
        assert.ok(!seen.includes(name), `${name} reached git (${log})`);
      }
    }

    // The control: plain git in the same clone does run the hook.
    git(work, "fetch", "--quiet", "origin");
    assert.match(readFileSync(hookLog, "utf8"), /^reference-transaction ran:/m);
  });
});

describe("winch step: the GitHub API address (review of #14, finding 8)", () => {
  it("refuses plain http to a host that is not loopback before any request carries the token", async () => {
    const { work } = reposWith();
    const agent = standInAgent(scratch, { artifact: "write" });
    let requests = 0;
    let stderr = "";
    const code = await run(
      ["step", "plan", "1"],
      {
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
        },
      },
      {
        cwd: work,
        env: envWith(agent.bin, {
          GITHUB_REPOSITORY: "acme/widgets",
          GITHUB_API_URL: "http://api.example.invalid",
        }),
        fetch: async () => {
          requests += 1;
          return new Response("{}");
        },
      },
    );
    assert.equal(code, 1);
    assert.match(
      stderr,
      /must use https \(plain http only for a loopback host\), got http:\/\/api\.example\.invalid/,
    );
    assert.equal(requests, 0);
    assert.equal(existsSync(journalOf(work)), false);
  });
});

describe("winch step from the bundle", () => {
  it("hands the agent the skill built into the single file", async () => {
    const bundle = join(mkdtempSync(join(scratch, "build-")), "winch.mjs");
    const build = await node(
      [join(root, "scripts/build.ts"), bundle],
      root,
      process.env,
    );
    assert.equal(build.code, 0, build.stderr);

    // GitHub is played by a local server, so the bundle runs its real adapters offline.
    const github = await gitHubServer({ title: TITLE, body: DESCRIPTION });
    try {
      const r = reposWith();
      githubOrigin(r);
      const agent = standInAgent(scratch, { artifact: "write" });
      const result = await node([bundle, "step", "plan", "1"], r.work, {
        ...envWith(agent.bin),
        GITHUB_REPOSITORY: "acme/widgets",
        GITHUB_API_URL: github.apiUrl,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(agent.record().skill, SKILL);
      assert.equal(readJournal(journalOf(r.work))[0]?.outcome, "completed");
      // The bundle published: the plan is on the branch on origin, with winch's ## Vision, and
      // the state comment is on the item. No step opens a pull request since #44; the run's
      // action does after the last phase, and the GitHub adapters' pull request, link and
      // comments are held by the recorded answers of test/publish.test.ts.
      assert.equal(
        `${git(r.origin, "show", `winch/1-add-a-greeting:${ITEM_DIR}/plan.md`)}\n`,
        withNoVision(completePlan()),
      );
      assert.deepEqual(github.pulls, []);
      assert.equal(github.comments.length, 1);
      assert.match(
        github.comments[0]?.body ?? "",
        /^### winch state of item 1$/m,
      );
    } finally {
      await github.close();
    }
  });
});

describe("winch step: the inputs of a step (#36)", () => {
  // review and phase run here as stand-in steps, so a test of the inputs needs no artifact of
  // their format, with the real rows of STEP_INPUTS, through the same function `winch step`
  // calls; test/review.test.ts gives the registered review its inputs.
  const STAND_IN_STEPS: Record<string, StepDefinition> = {
    ...STEPS,
    review: { skill: "winch-plan", artifact: "review.md", scope: "item" },
    phase: {
      skill: "winch-plan",
      artifact: "phases/{phase}.md",
      scope: "item",
    },
  };
  // A comment and the last line break: a setup.yaml built again from the parsed setup, or read
  // through git's text output, would differ from these bytes. A phase changes code, so it
  // starts only with checks to run (#41).
  const SETUP_TEXT = `# The setup as written, comments included.\n${allowing(MAIN_SETUP, [ACTOR])}checks: ["true"]\n`;
  const LESSONS = "# Lessons\n\n- Main's lesson.\n";
  const VISION = "# Vision\n\nMain's vision.\n";

  function reposWithFiles(files: Record<string, string>, setup = SETUP_TEXT) {
    const r = makeRepos({ [SETUP_PATH]: setup, ...files });
    repos.push(r);
    return r;
  }

  async function stepIn(
    work: string,
    agent: StandIn,
    stepName: string,
    options: AttemptOptions = {},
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
        cwd: work,
        env: envWith(agent.bin),
        tracker: () => trackerWith(),
        host: () => new MemoryHost(),
        steps: STAND_IN_STEPS,
      },
      options,
    );
    return { code, stdout, stderr };
  }

  /** The input files the agent found, as text by name. */
  function inputsSeen(seen: StandInRecord): Record<string, string> {
    assert.ok(seen.inputs !== null, "the agent got no WINCH_INPUT_DIR");
    return Object.fromEntries(
      Object.entries(seen.inputs).map(([name, data]) => [
        name,
        Buffer.from(data, "base64").toString("utf8"),
      ]),
    );
  }

  function promptOf(seen: StandInRecord): string {
    return seen.args[1] ?? "";
  }

  /** Puts a commit on origin's default branch, as a person merging there would. */
  function commitOnMain(r: Repos, change: (dir: string) => void): string {
    const dir = mkdtempSync(join(r.root, "main-"));
    git(r.root, "clone", "--quiet", r.origin, dir);
    change(dir);
    git(dir, "add", "--all");
    git(dir, "commit", "--quiet", "-m", "Change main");
    git(dir, "push", "--quiet", "origin", "main");
    return git(dir, "rev-parse", "HEAD");
  }

  it("has a row for every registered step, and the rows are the table of #36", () => {
    for (const name of Object.keys(STEPS)) {
      assert.ok(stepInputs(name) !== null, `${name} has no row`);
    }
    const yes = (name: string, file: string) =>
      stepInputs(name)?.files.includes(file as never) ?? false;
    const table: Record<string, boolean[]> = {
      // plan, plan-review, phase, review, fix
      "setup.yaml": [true, true, true, true, true],
      "lessons.md": [true, true, true, true, true],
      "vision.md": [true, false, true, false, true],
      "checks.txt": [false, false, true, false, true],
      "failed-attempt.patch": [false, false, true, false, true],
      "completeness.txt": [true, false, false, false, false],
      "diff.patch": [false, false, false, true, false],
    };
    const steps = ["plan", "plan-review", "phase", "review", "fix"];
    for (const [file, row] of Object.entries(table)) {
      assert.deepEqual(
        steps.map((name) => yes(name, file)),
        row,
        file,
      );
    }
    assert.deepEqual(
      steps.map((name) => [stepInputs(name)?.phase, stepInputs(name)?.round]),
      [
        [false, "optional"],
        [false, true],
        [true, false],
        [false, true],
        [false, true],
      ],
    );
  });

  it("hands a stand-in review the setup and the lessons from main, no vision, and its round", async () => {
    const r = reposWithFiles({
      "docs/lessons.md": LESSONS,
      "docs/vision.md": VISION,
    });
    // What the item branch holds must not change what its own steps are told.
    seedBranch(r, {
      "docs/lessons.md": "# Lessons from the branch\n",
      "docs/vision.md": "# Vision from the branch\n",
      [SETUP_PATH]: "version: 1\n",
    });
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
      // What the agent writes there goes nowhere.
      writeInputs: { "setup.yaml": "changed by the agent\n", "own.txt": "x\n" },
    });
    const result = await stepIn(r.work, agent, "review", { round: 2 });
    assert.equal(result.code, 0, result.stderr);
    const seen = agent.record();
    const inputDir = seen.env.WINCH_INPUT_DIR ?? "";
    assert.ok(isAbsolute(inputDir));
    assert.deepEqual(Object.keys(seen.inputs ?? {}), [
      "lessons.md",
      "setup.yaml",
    ]);
    assert.deepEqual(
      Buffer.from(seen.inputs?.["setup.yaml"] ?? "", "base64"),
      Buffer.from(SETUP_TEXT),
    );
    assert.equal(inputsSeen(seen)["lessons.md"], LESSONS);

    const prompt = promptOf(seen);
    const main = git(r.work, "rev-parse", "origin/main");
    assert.ok(
      prompt.includes(
        `- setup.yaml: ${join(inputDir, "setup.yaml")} (.winch/setup.yaml from origin/main at ${main})`,
      ),
      prompt,
    );
    assert.ok(
      prompt.includes(
        `- lessons.md: ${join(inputDir, "lessons.md")} (docs/lessons.md from origin/main at ${main})`,
      ),
      prompt,
    );
    assert.doesNotMatch(prompt, /vision/i);
    assert.match(prompt, /^Review round: 2$/m);
    assert.doesNotMatch(prompt, /^Phase:/m);
    assert.match(prompt, /^Do not commit, push or comment on the item/m);

    assert.equal(seen.env.WINCH_ROUND, "2");
    assert.ok(!seen.envNames.includes("WINCH_PHASE"));
    assert.deepEqual(seen.args.slice(-3), [
      "--add-dir",
      dirname(dirname(seen.env.WINCH_SKILL_FILE ?? "")),
      inputDir,
    ]);
    const [attempt] = readJournal(journalOf(r.work));
    assert.equal(attempt?.step, "review");
    assert.equal(attempt?.round, 2);
    assert.equal(attempt?.phase, null);
    assert.equal(existsSync(inputDir), false);
    // Nothing of the input directory reached the branch.
    assert.equal(
      git(r.origin, "ls-tree", "-r", "--name-only", BRANCH).includes("own.txt"),
      false,
    );
  });

  it("hands a stand-in phase the vision from main, its phase and a file a later item hands over", async () => {
    const r = reposWithFiles({
      "docs/lessons.md": LESSONS,
      "docs/vision.md": VISION,
    });
    // Phase 3 follows the two phases the record holds as done (#41).
    const done = (phase: number) => ({
      phase,
      commit: git(r.work, "rev-parse", "origin/main"),
      fixAttempts: 0,
      humanCheck: null,
    });
    seedBranch(r, {
      "docs/vision.md": "# Vision from the branch\n",
      [`${ITEM_DIR}/${RECORD_FILE}`]: serializeRecord({
        ...emptyRecord("1"),
        phases: [done(1), done(2)],
      }),
    });
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "phases/3.md",
    });
    let handOver: HandOver | null = null;
    const result = await stepIn(r.work, agent, "phase", {
      phase: 3,
      handed: (at) => {
        handOver = at;
        return { "checks.txt": Buffer.from("npm test: 1 failing\n") };
      },
    });
    assert.equal(result.code, 0, result.stderr);
    const seen = agent.record();
    const inputDir = seen.env.WINCH_INPUT_DIR ?? "";
    assert.deepEqual(inputsSeen(seen), {
      "checks.txt": "npm test: 1 failing\n",
      "lessons.md": LESSONS,
      "setup.yaml": SETUP_TEXT,
      "vision.md": VISION,
    });
    const prompt = promptOf(seen);
    const main = git(r.work, "rev-parse", "origin/main");
    for (const name of [
      "setup.yaml",
      "lessons.md",
      "vision.md",
      "checks.txt",
    ]) {
      assert.ok(
        prompt.includes(`- ${name}: ${join(inputDir, name)} (`),
        `${name} is not named with its full path:\n${prompt}`,
      );
    }
    assert.ok(
      prompt.includes(`(docs/vision.md from origin/main at ${main})`),
      prompt,
    );
    assert.ok(
      prompt.includes("(the output of the checks of the last, red attempt)"),
      prompt,
    );
    // A file of the row that nobody handed over is not named.
    assert.doesNotMatch(prompt, /failed-attempt\.patch/);
    assert.match(prompt, /^Phase: 3$/m);
    assert.doesNotMatch(prompt, /^Review round:/m);
    assert.equal(seen.env.WINCH_PHASE, "3");
    assert.ok(!seen.envNames.includes("WINCH_ROUND"));
    assert.equal(readJournal(journalOf(r.work))[0]?.phase, "3");
    assert.equal((handOver as HandOver | null)?.branch.branch, BRANCH);
    assert.equal((handOver as HandOver | null)?.loaded.commit, main);
    assert.equal(existsSync(inputDir), false);
  });

  it("says in the prompt that there is no vision and no lessons when main holds neither, and writes neither", async () => {
    const r = reposWithFiles({});
    seedBranch(r, {
      "docs/lessons.md": "# Lessons from the branch\n",
      "docs/vision.md": "# Vision from the branch\n",
    });
    const agent = standInAgent(scratch, {
      artifact: "write",
      artifactName: "phases/1.md",
    });
    const result = await stepIn(r.work, agent, "phase", { phase: 1 });
    assert.equal(result.code, 0, result.stderr);
    const seen = agent.record();
    assert.deepEqual(Object.keys(seen.inputs ?? {}), ["setup.yaml"]);
    const main = git(r.work, "rev-parse", "origin/main");
    const prompt = promptOf(seen);
    assert.ok(
      prompt.includes(
        `There is no vision file: docs/vision.md does not exist on origin/main at ${main}, so no vision.md is given.`,
      ),
      prompt,
    );
    assert.ok(
      prompt.includes(
        `There is no lessons file: docs/lessons.md does not exist on origin/main at ${main}, so no lessons.md is given.`,
      ),
      prompt,
    );
  });

  it("takes a file on the way to the vision path for no vision", async () => {
    const r = reposWithFiles(
      { notes: "a file, not a directory\n" },
      `${SETUP_TEXT}paths: { vision: notes/vision.md }\n`,
    );
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await stepIn(r.work, agent, "plan");
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(Object.keys(agent.record().inputs ?? {}), ["setup.yaml"]);
    assert.match(
      promptOf(agent.record()),
      /^There is no vision file: notes\/vision\.md does not exist on /m,
    );
  });

  it("reads the vision from paths.vision on main", async () => {
    const setup = `${SETUP_TEXT}paths:\n  vision: notes/VISION.md\n  archive: archive\n`;
    const r = reposWithFiles(
      { "notes/VISION.md": VISION, "docs/vision.md": "# Not this one\n" },
      setup,
    );
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await stepIn(r.work, agent, "plan");
    assert.equal(result.code, 0, result.stderr);
    const seen = agent.record();
    assert.equal(inputsSeen(seen)["vision.md"], VISION);
    assert.match(promptOf(seen), /\(notes\/VISION\.md from origin\/main at /);

    const missing = reposWithFiles({ "docs/vision.md": VISION }, setup);
    const other = standInAgent(scratch, { artifact: "write" });
    assert.equal((await stepIn(missing.work, other, "plan")).code, 0);
    assert.equal(inputsSeen(other.record())["vision.md"], undefined);
    assert.match(
      promptOf(other.record()),
      /^There is no vision file: notes\/VISION\.md does not exist on origin\/main at [0-9a-f]{40}, so no vision\.md is given\.$/m,
    );
  });

  for (const [kind, vision, put, what] of [
    [
      "a symbolic link",
      "docs/vision.md",
      (dir: string) => {
        writeFile(join(dir, "README.vision"), VISION);
        symlinkSync("../README.vision", join(dir, "docs/vision.md"));
      },
      "docs/vision.md is a symbolic link",
    ],
    [
      "a directory",
      "docs/vision.md",
      (dir: string) => writeFile(join(dir, "docs/vision.md/inside"), VISION),
      "docs/vision.md is a directory",
    ],
    [
      "a submodule",
      "docs/vision.md",
      (dir: string) => {
        const head = git(dir, "rev-parse", "HEAD");
        git(
          dir,
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${head},docs/vision.md`,
        );
        // An unpopulated submodule, so that adding everything keeps the entry.
        mkdirSync(join(dir, "docs/vision.md"));
      },
      "docs/vision.md is a submodule",
    ],
    [
      "a symbolic link on the way",
      "notes/vision.md",
      (dir: string) => {
        writeFile(join(dir, "real/vision.md"), VISION);
        symlinkSync("real", join(dir, "notes"));
      },
      "notes is a symbolic link",
    ],
  ] as const) {
    it(`does not follow ${kind} where the vision file should be, and starts no attempt`, async () => {
      const r = reposWithFiles(
        { "docs/lessons.md": LESSONS },
        `${SETUP_TEXT}paths: { vision: ${vision} }\n`,
      );
      const main = commitOnMain(r, put);
      assert.ok(
        git(r.origin, "ls-tree", "-r", "main").includes(
          vision.split("/")[0] ?? "",
        ),
      );
      const agent = standInAgent(scratch, { artifact: "write" });
      const result = await stepIn(r.work, agent, "plan");
      assert.equal(result.code, 1);
      assert.equal(
        result.stderr,
        `winch step: the vision file ${vision} on origin/main at ${main} is not a regular file: ${what}; winch does not follow it\n`,
      );
      assert.equal(existsSync(journalOf(r.work)), false);
      assert.throws(() => agent.record(), /ENOENT/);

      // A step that does not get the vision does not read it.
      const reviewer = standInAgent(scratch, {
        artifact: "write",
        artifactName: "review.md",
      });
      const review = await stepIn(r.work, reviewer, "review", { round: 1 });
      assert.equal(review.code, 0, review.stderr);
    });
  }

  it("does not follow a symbolic link where the lessons file should be", async () => {
    const r = reposWithFiles({});
    const main = commitOnMain(r, (dir) => {
      writeFile(join(dir, "LESSONS.md"), LESSONS);
      writeFile(join(dir, "docs/.keep"), "");
      symlinkSync("../LESSONS.md", join(dir, "docs/lessons.md"));
    });
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await stepIn(r.work, agent, "plan");
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      `winch step: the lessons file docs/lessons.md on origin/main at ${main} is not a regular file: docs/lessons.md is a symbolic link; winch does not follow it\n`,
    );
    assert.equal(existsSync(journalOf(r.work)), false);
  });

  it("gives each attempt the files of the commit its own setup came from", async () => {
    const r = reposWithFiles({ "docs/lessons.md": LESSONS });
    const first = standInAgent(scratch, { artifact: "write" });
    assert.equal((await stepIn(r.work, first, "plan")).code, 0);
    const later = "# Lessons\n\n- A lesson merged between two attempts.\n";
    const moved = commitOnMain(r, (dir) =>
      writeFile(join(dir, "docs/lessons.md"), later),
    );
    const second = standInAgent(scratch, {
      artifact: "write",
      plan: completePlan("# Plan: Another plan."),
    });
    assert.equal((await stepIn(r.work, second, "plan")).code, 0);
    assert.equal(inputsSeen(first.record())["lessons.md"], LESSONS);
    assert.equal(inputsSeen(second.record())["lessons.md"], later);
    assert.equal(readJournal(journalOf(r.work))[1]?.setupVersion, moved);
  });

  it("removes an input directory the agent made unwritable, with a locked directory inside (review of #50, finding 1)", async () => {
    const r = reposWithFiles({});
    const agent = standInAgent(scratch, {
      artifact: "write",
      lockInputDir: true,
    });
    const result = await stepIn(r.work, agent, "plan");
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /could not be removed/);
    assert.equal(existsSync(agent.record().env.WINCH_INPUT_DIR ?? ""), false);
  });

  it("gives back permissions only along real directories, never through a link (review of #50, finding 1)", () => {
    const parent = mkdtempSync(join(scratch, "locked-parent-"));
    const outside = mkdtempSync(join(scratch, "outside-"));
    chmodSync(outside, 0o500);
    const dirs = new TemporaryDirs(parent);
    const dir = dirs.make("winch-input-");
    symlinkSync(outside, join(dir, "link"));
    mkdirSync(join(dir, "locked"));
    chmodSync(join(dir, "locked"), 0o000);
    chmodSync(dir, 0o500);
    assert.deepEqual(dirs.removeAll(), []);
    assert.deepEqual(readdirSync(parent), []);
    assert.equal(lstatSync(outside).mode & 0o777, 0o500);
    chmodSync(outside, 0o700);
  });

  it("records the attempt's round in a budget stop", async () => {
    const r = reposWithFiles(
      {},
      `${SETUP_TEXT}limits: { budget-usd: 0.0123 }\n`,
    );
    const first = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
    });
    assert.equal((await stepIn(r.work, first, "review", { round: 1 })).code, 0);
    const second = standInAgent(scratch, {
      artifact: "write",
      artifactName: "review.md",
    });
    const refused = await stepIn(r.work, second, "review", { round: 2 });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /refused to start review for item 1/);
    const record = JSON.parse(
      readFileSync(join(r.work, ITEM_DIR, "execution-record.json"), "utf8"),
    );
    assert.deepEqual(record.stopped, {
      reason: "budget",
      step: "review",
      round: 2,
    });
  });

  it("refuses a handed file the step's row does not list, a phase or a round the step has not, and one it lacks", async () => {
    const r = reposWithFiles({});
    const agent = standInAgent(scratch, { artifact: "write" });
    const handed = await stepIn(r.work, agent, "phase", {
      phase: 1,
      handed: () => ({ "diff.patch": Buffer.from("diff\n") }),
    });
    assert.equal(handed.code, 1);
    assert.equal(
      handed.stderr,
      "winch step: diff.patch was handed to the step phase, whose inputs are setup.yaml, lessons.md, vision.md, checks.txt, failed-attempt.patch\n",
    );
    const forged = await stepIn(r.work, agent, "plan", {
      handed: () =>
        ({
          "setup.yaml": Buffer.from("version: 1\n"),
        }) as unknown as HandedFiles,
    });
    assert.equal(forged.code, 1);
    assert.match(
      forged.stderr,
      /setup\.yaml is not an input file a later step hands over/,
    );
    for (const [stepName, options, message] of [
      [
        "plan",
        { phase: 1 },
        "the step plan has no phase, but phase 1 was given",
      ],
      [
        "plan",
        { round: 0 },
        "the step plan needs its round as a whole number from 1, got 0",
      ],
      [
        "review",
        {},
        "the step review needs its round as a whole number from 1, and none was given: winch run gives it",
      ],
      [
        "phase",
        { phase: 0 },
        "the step phase needs its phase as a whole number from 1, got 0",
      ],
      [
        "phase",
        { phase: 1, round: 2 },
        "the step phase has no round, but round 2 was given",
      ],
    ] as const) {
      const result = await stepIn(r.work, agent, stepName, options);
      assert.equal(result.code, 2, stepName);
      assert.equal(result.stderr, `winch step: ${message}\n`);
    }
    assert.equal(existsSync(journalOf(r.work)), false);
    assert.throws(() => agent.record(), /ENOENT/);
  });

  it("removes the input directory when a write into it fails, and starts no attempt", async () => {
    // A lessons file larger than the file size limit winch runs under: the write of its copy
    // into the input directory fails half done (EFBIG), as on a full disk.
    const r = reposWithFiles({ "docs/lessons.md": "lesson\n".repeat(300_000) });
    githubOrigin(r);
    const agent = standInAgent(scratch, { artifact: "write" });
    const github = await gitHubServer({ title: TITLE, body: DESCRIPTION });
    const temporary = mkdtempSync(join(scratch, "tmpdir-"));
    try {
      const result = await node(
        [
          "-c",
          'ulimit -f 512 && exec "$0" "$@"',
          process.execPath,
          join(root, "src/cli.ts"),
          "step",
          "plan",
          "1",
        ],
        r.work,
        {
          ...envWith(agent.bin),
          GITHUB_REPOSITORY: "acme/widgets",
          GITHUB_API_URL: github.apiUrl,
          TMPDIR: temporary,
        },
        "sh",
      );
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /^winch step: EFBIG/m);
      assert.deepEqual(readdirSync(temporary), []);
      assert.equal(existsSync(journalOf(r.work)), false);
      assert.throws(() => agent.record(), /ENOENT/);
    } finally {
      await github.close();
    }
  });
});

/** True once the process is gone or a zombie, which is gone for every purpose here. */
function processEnded(pid: number): boolean {
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  });
  if (ps.error !== undefined || ps.status === null) {
    throw new Error(
      `ps cannot run, so process ${pid} cannot be checked: ${ps.error?.message ?? ps.signal}`,
    );
  }
  const state = ps.stdout.trim();
  return state === "" || state.startsWith("Z");
}

/** Waits until the stand-in's record exists and parses. */
async function waitForRecord(agent: StandIn): Promise<StandInRecord> {
  let record: StandInRecord | null = null;
  await waitFor("the agent to start", () => {
    try {
      record = agent.record();
      return true;
    } catch {
      return false;
    }
  });
  return record as unknown as StandInRecord;
}

/** The promise's value, or a failure after 30 seconds. */
async function within<T>(what: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${what}`)),
      30_000,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function node(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  command = process.execPath,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
