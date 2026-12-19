import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  accountFailure,
  findOnPath,
  placeFromEnv,
  profilesInUse,
} from "../src/check.ts";
import { defaultLaunchers } from "../src/launch/adapters.ts";
import {
  ClaudeLauncher,
  OPENROUTER_SUBSCRIPTION_REFUSAL,
} from "../src/launch/claude.ts";
import type { LaunchAdapter } from "../src/launch/contract.ts";
import { type Context, run } from "../src/main.ts";
import { parseSetup, resolveProfile, SETUP_PATH } from "../src/setup.ts";
import { STEP_NAMES } from "../src/steps.ts";
import { makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import {
  MAIN_SETUP,
  OPENROUTER_ON_CI,
  OPENROUTER_SUBSCRIPTION,
} from "./helpers/setups.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "winch-check-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

function reposWith(setup: string): Repos {
  const r = makeRepos({ [SETUP_PATH]: setup });
  repos.push(r);
  return r;
}

/** A directory holding an executable stand-in for a provider command; it is never run. */
function binWith(command: string): string {
  const dir = mkdtempSync(join(scratch, "bin-"));
  const path = join(dir, command);
  writeFile(path, "#!/bin/sh\nexit 1\n");
  chmodSync(path, 0o755);
  return dir;
}

/** A directory whose only command is git, which the setup loader runs. */
const gitBin = mkdtempSync(join(scratch, "git-bin-"));
symlinkSync(
  findOnPath("git", process.env) ?? assert.fail("git is not on PATH"),
  join(gitBin, "git"),
);

/**
 * `winch check` in process. The setup loader gets the same environment, so git is put on its
 * PATH after the directories the test names and the machine's git configuration is ignored.
 */
async function check(
  cwd: string,
  env: Context["env"],
  launchers?: Context["launchers"],
) {
  const full = {
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    ...env,
    PATH: [env.PATH, gitBin].filter(Boolean).join(delimiter),
  };
  return checkWith(cwd, full, launchers);
}

/** `winch check` in process with exactly the environment given. */
async function checkWith(
  cwd: string,
  env: Context["env"],
  launchers?: Context["launchers"],
) {
  let stdout = "";
  let stderr = "";
  const code = await run(
    ["check"],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    { cwd, env, ...(launchers === undefined ? {} : { launchers }) },
  );
  return { code, stdout, stderr };
}

/** What or-review, the profile of review on CI in MAIN_SETUP, needs to start (#21). */
const REVIEW_ON_CI = {
  OPENROUTER_API_KEY: "test-value",
  PATH: [binWith("claude"), binWith("codex")].join(delimiter),
};

// Subscription is allowed on CI here, so that only the account rule can refuse it.
const SUBSCRIPTION_ON_CI = MAIN_SETUP.replace(
  "ci: [opus-api, or-review, cx-review]",
  "ci: [opus-api, or-review, cx-review, opus-sub]",
).replace("ci: opus-api }", "ci: opus-sub }");

describe("winch check", () => {
  const { work } = reposWith(MAIN_SETUP);

  it("confirms a secret:NAME account on CI when the variable is set", async () => {
    const result = await check(work, {
      CI: "true",
      ANTHROPIC_API_KEY: "test-value",
      // steps.review.ci of MAIN_SETUP is or-review, which needs its own key (#21).
      OPENROUTER_API_KEY: "test-value",
      PATH: binWith("claude"),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    const lines = result.stdout.trimEnd().split("\n");
    assert.deepEqual(lines[0], "Place: ci");
    assert.match(
      lines[1] ?? "",
      /^Setup: \.winch\/setup\.yaml from origin\/main at [0-9a-f]{40}$/,
    );
    assert.deepEqual(lines.slice(2), [
      "Default profile: opus-api (provider claude, model claude-opus-5-5, effort high)",
      "Steps: plan, plan-review, phase, fix",
      "Account: secret:ANTHROPIC_API_KEY",
      "Can start without a human: yes, ANTHROPIC_API_KEY is set and claude is on PATH",
      "Profile: or-review (provider openrouter, model anthropic/claude-haiku-5.5)",
      "Steps: review",
      "Account: secret:OPENROUTER_API_KEY",
      "Can start without a human: yes, OPENROUTER_API_KEY is set and claude is on PATH",
    ]);
  });

  it("fails and names the variable when it is missing", async () => {
    const result = await check(work, { GITHUB_ACTIONS: "true", PATH: "" });
    assert.notEqual(result.code, 0);
    assert.match(result.stdout, /Can start without a human: no/);
    assert.match(result.stderr, /ANTHROPIC_API_KEY is not set or is empty/);
  });

  it("fails when the variable is empty", async () => {
    const result = await check(work, {
      CI: "1",
      ANTHROPIC_API_KEY: "",
      PATH: "",
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /ANTHROPIC_API_KEY/);
  });

  it("refuses a subscription profile on CI, even with its command on PATH", async () => {
    const { work: ciWork } = reposWith(SUBSCRIPTION_ON_CI);
    const result = await check(ciWork, { CI: "true", PATH: binWith("claude") });
    assert.notEqual(result.code, 0);
    assert.match(result.stdout, /Default profile: opus-sub/);
    assert.match(result.stderr, /a subscription account cannot start on CI/);
  });

  it("confirms a subscription profile locally when the provider's command is on PATH", async () => {
    const result = await check(work, { PATH: binWith("claude") });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Place: local$/m);
    assert.match(result.stdout, /^Account: subscription$/m);
    assert.match(result.stdout, /yes, claude is on PATH/);
  });

  it("fails locally when the provider's command is not on PATH", async () => {
    const result = await check(work, { PATH: binWith("codex") });
    assert.notEqual(result.code, 0);
    assert.match(
      result.stderr,
      /the command claude for provider claude is not on PATH/,
    );
  });

  it("fails when the default profile is not allowed for the place", async () => {
    const { work: looseWork } = reposWith(
      MAIN_SETUP.replace("ci: opus-api }", "ci: opus-sub }"),
    );
    const result = await check(looseWork, { CI: "true", PATH: "" });
    assert.notEqual(result.code, 0);
    assert.match(
      result.stderr,
      /default\.ci names the profile "opus-sub", which allowed\.ci does not list/,
    );
  });

  it("fails with the reason when the setup cannot be read", async () => {
    const result = await check(scratch, { PATH: "" });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /^winch check: .* is not inside a git repository\n$/,
    );
  });

  it("rejects extra arguments with usage", async () => {
    const code = await run(["check", "now"], {
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 2);
  });
});

describe("winch check confirms only what winch step can start (#17)", () => {
  it("fails for a profile whose provider has no launch adapter, with winch step's reason", async () => {
    const { work } = reposWith(
      MAIN_SETUP.replace("ci: opus-api }", "ci: cx-review }"),
    );
    const result = await check(work, {
      CI: "true",
      OPENAI_API_KEY: "test-value",
      // So that or-review, the profile of review on CI, can start (#21).
      OPENROUTER_API_KEY: "test-value",
      PATH: binWith("claude"),
    });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Can start without a human: no/);
    assert.equal(
      result.stderr,
      'winch check: profile "cx-review" uses provider codex, which has no launch adapter\n',
    );
  });

  it("looks the provider up among the launch adapters and commands winch has, never inherited names", async () => {
    const { work } = reposWith(
      MAIN_SETUP.replace(
        "opus-sub:  { provider: claude,",
        "opus-sub:  { provider: toString,",
      ),
    );
    const result = await check(work, { PATH: binWith("claude") });
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      'winch check: profile "opus-sub" uses provider toString, which has no launch adapter\n',
    );
    assert.equal(
      accountFailure(
        "toString",
        { kind: "subscription" },
        "local",
        {},
        "linux",
      ),
      "provider toString has no local command for a subscription account",
    );
  });

  it("confirms a provider that has a launch adapter in the context", async () => {
    const { work } = reposWith(
      MAIN_SETUP.replace("ci: opus-api }", "ci: cx-review }"),
    );
    const launcher: LaunchAdapter = {
      command: "codex",
      accountRefusal: () => null,
      commandRefusal: () => null,
      launch: () => assert.fail("winch check never starts an agent"),
    };
    const result = await check(
      work,
      { CI: "true", OPENAI_API_KEY: "test-value", ...REVIEW_ON_CI },
      { ...defaultLaunchers(), codex: launcher },
    );
    assert.equal(result.code, 0, result.stderr);
  });

  it("refuses an account the context's launch adapter refuses, with the adapter's reason", async () => {
    const { work } = reposWith(
      MAIN_SETUP.replace("ci: opus-api }", "ci: cx-review }"),
    );
    const launcher: LaunchAdapter = {
      command: "codex",
      accountRefusal: (account) =>
        account.kind === "secret" ? `no ${account.name} here` : null,
      commandRefusal: () => null,
      launch: () => assert.fail("winch check never starts an agent"),
    };
    const result = await check(
      work,
      { CI: "true", OPENAI_API_KEY: "test-value", ...REVIEW_ON_CI },
      { ...defaultLaunchers(), codex: launcher },
    );
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "winch check: no OPENAI_API_KEY here\n");
  });

  it("refuses an account that names the tracker's token, as winch step does", async () => {
    const { work } = reposWith(
      MAIN_SETUP.replace("secret:ANTHROPIC_API_KEY", "secret:GITHUB_TOKEN"),
    );
    const result = await check(work, {
      CI: "true",
      GITHUB_TOKEN: "test-token",
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /profiles\.opus-api\.account names GITHUB_TOKEN, which holds winch's own GitHub token/,
    );
  });

  it("reads an account's variable only as one the environment holds, never an inherited name (review of #19, finding 1)", async () => {
    for (const name of [
      "toString",
      "constructor",
      "hasOwnProperty",
      "valueOf",
      "__proto__",
    ]) {
      for (const env of [{}, process.env]) {
        assert.equal(
          accountFailure(
            "claude",
            { kind: "secret", name },
            "ci",
            env,
            "linux",
          ),
          `the environment variable ${name} is not set or is empty`,
        );
      }
    }
    const { work } = reposWith(
      MAIN_SETUP.replace("secret:ANTHROPIC_API_KEY", "secret:toString"),
    );
    const result = await check(work, {
      CI: "true",
      // So that or-review, the profile of review on CI, can start (#21).
      OPENROUTER_API_KEY: "test-value",
      PATH: binWith("claude"),
    });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Can start without a human: no/);
    assert.equal(
      result.stderr,
      "winch check: the environment variable toString is not set or is empty\n",
    );
  });

  it("reads the setup with the context's environment, not the process's", async () => {
    const { work } = reposWith(MAIN_SETUP);
    const noGit = mkdtempSync(join(scratch, "no-git-"));
    const result = await checkWith(work, {
      CI: "true",
      ANTHROPIC_API_KEY: "test-value",
      PATH: noGit,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    });
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "winch check: git is not on PATH\n");
  });
});

describe("winch check with an openrouter profile (#22)", () => {
  it("confirms the profile when the key's variable is set, with the adapters winch step uses", async () => {
    const { work } = reposWith(OPENROUTER_ON_CI);
    const result = await check(work, {
      CI: "true",
      OPENROUTER_API_KEY: "test-value",
      PATH: binWith("claude"),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(result.stdout.trimEnd().split("\n").slice(2), [
      "Default profile: or-review (provider openrouter, model anthropic/claude-haiku-5.5)",
      "Steps: plan, plan-review, phase, review, fix",
      "Account: secret:OPENROUTER_API_KEY",
      "Can start without a human: yes, OPENROUTER_API_KEY is set and claude is on PATH",
    ]);
  });

  it("fails with the reason when the key's variable is not set or is empty", async () => {
    const { work } = reposWith(OPENROUTER_ON_CI);
    for (const value of [undefined, ""]) {
      const result = await check(work, {
        CI: "true",
        PATH: "",
        ...(value === undefined ? {} : { OPENROUTER_API_KEY: value }),
        // Another provider's key is no stand-in for this one.
        ANTHROPIC_API_KEY: "test-value",
      });
      assert.equal(result.code, 1);
      assert.match(result.stdout, /Can start without a human: no/);
      assert.equal(
        result.stderr,
        "winch check: the environment variable OPENROUTER_API_KEY is not set or is empty\n",
      );
    }
  });

  it("refuses a subscription locally and on CI with the adapter's one reason", async () => {
    const { work } = reposWith(OPENROUTER_SUBSCRIPTION);
    for (const env of [
      { PATH: binWith("claude") },
      // steps.review.ci is or-review, which can start with its key (#21).
      { CI: "true", OPENROUTER_API_KEY: "test-value", PATH: binWith("claude") },
    ]) {
      const result = await check(work, env);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /^Account: subscription$/m);
      assert.equal(
        result.stderr,
        `winch check: ${OPENROUTER_SUBSCRIPTION_REFUSAL}\n`,
      );
    }
  });

  it("still refuses an account that names winch's own GitHub token", async () => {
    const { work } = reposWith(
      OPENROUTER_ON_CI.replace("secret:OPENROUTER_API_KEY", "secret:GH_TOKEN"),
    );
    const result = await check(work, { CI: "true", GH_TOKEN: "test-token" });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /profiles\.or-review\.account names GH_TOKEN, which holds winch's own GitHub token/,
    );
  });
});

describe("place and PATH", () => {
  it("is CI when GITHUB_ACTIONS or CI is set and non-empty", () => {
    assert.equal(placeFromEnv({}), "local");
    assert.equal(placeFromEnv({ CI: "" }), "local");
    assert.equal(placeFromEnv({ CI: "true" }), "ci");
    assert.equal(placeFromEnv({ GITHUB_ACTIONS: "true" }), "ci");
  });

  it("finds only executable files", () => {
    const dir = binWith("claude");
    const plain = mkdtempSync(join(scratch, "plain-"));
    writeFile(join(plain, "codex"), "not executable\n");
    const env = { PATH: [plain, dir].join(delimiter) };
    assert.equal(findOnPath("claude", env, "linux"), join(dir, "claude"));
    assert.equal(findOnPath("codex", env, "linux"), null);
  });
});

describe("winch check warns about .winch/ in a formatter's configuration", () => {
  const CI_ENV = {
    CI: "true",
    ANTHROPIC_API_KEY: "test-value",
    OPENROUTER_API_KEY: "test-value",
    PATH: binWith("claude"),
  };
  const withFiles = (files: Record<string, string>): Repos => {
    const r = makeRepos({ [SETUP_PATH]: MAIN_SETUP, ...files });
    repos.push(r);
    return r;
  };
  const warning = (file: string, commit: string) =>
    `Warning: winch finds no "!.winch" in files.includes of ${file} on origin/main at ${commit}; a check that runs Biome reaches the files winch writes under .winch/ and can stop a step`;
  const commitOf = (stdout: string) =>
    /^Setup: .* at ([0-9a-f]{40})$/m.exec(stdout)?.[1] ?? assert.fail(stdout);
  const LEFT_OUT = '{"files":{"includes":["**","!.winch"]}}';

  it("warns last for a biome.json without files", async () => {
    const { work } = withFiles({ "biome.json": "{}" });
    const result = await check(work, CI_ENV);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    const lines = result.stdout.trimEnd().split("\n");
    assert.equal(lines.at(-1), warning("biome.json", commitOf(result.stdout)));
  });

  it("says nothing when biome.json leaves .winch out", async () => {
    const plain = await check(withFiles({}).work, CI_ENV);
    const { work } = withFiles({ "biome.json": LEFT_OUT });
    const result = await check(work, CI_ENV);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(
      result.stdout.replace(commitOf(result.stdout), "X"),
      plain.stdout.replace(commitOf(plain.stdout), "X"),
    );
  });

  it("warns for a biome.jsonc with a comment", async () => {
    const { work } = withFiles({
      "biome.jsonc": `// comment\n${LEFT_OUT}\n`,
    });
    const result = await check(work, CI_ENV);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      result.stdout.trimEnd().split("\n").at(-1),
      warning("biome.jsonc", commitOf(result.stdout)),
    );
  });

  it("does not read a biome.json that is only in the working tree", async () => {
    const { work } = withFiles({});
    writeFile(join(work, "biome.json"), "{}");
    const result = await check(work, CI_ENV);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /Warning:/);
  });

  it("keeps exit 1 and the stderr line when a profile cannot start, and warns on stdout", async () => {
    const { work } = withFiles({ "biome.json": "{}" });
    const { ANTHROPIC_API_KEY: _key, ...env } = CI_ENV;
    const result = await check(work, env);
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      "winch check: the environment variable ANTHROPIC_API_KEY is not set or is empty\n",
    );
    assert.equal(
      result.stdout.trimEnd().split("\n").at(-1),
      warning("biome.json", commitOf(result.stdout)),
    );
  });

  it("gives no warning for a .prettierrc without .prettierignore", async () => {
    const { work } = withFiles({ ".prettierrc": "{}" });
    const result = await check(work, CI_ENV);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /Warning:/);
  });

  it("gives no warning for this repository's own biome.json", async () => {
    const { work } = withFiles({
      "biome.json": readFileSync(join(root, "biome.json"), "utf8"),
    });
    const result = await check(work, CI_ENV);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /Warning:/);
  });
});

describe("winch check as a process", () => {
  const { work } = reposWith(MAIN_SETUP);
  // Built from scratch so the runner's own CI variables do not leak in.
  const env = {
    // A stand-in for claude, which winch check looks for on PATH (#21).
    PATH: [binWith("claude"), process.env.PATH ?? ""].join(delimiter),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    CI: "true",
    ANTHROPIC_API_KEY: "test-value",
    // steps.review.ci of MAIN_SETUP is or-review (#21).
    OPENROUTER_API_KEY: "test-value",
  };
  const bundleDir = mkdtempSync(join(scratch, "build-"));
  const bundle = join(bundleDir, "winch.mjs");

  it("runs from source", () => {
    const result = spawnSync(
      process.execPath,
      [join(root, "src/cli.ts"), "check"],
      {
        cwd: work,
        env,
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Can start without a human: yes/);
  });

  it("runs from the bundle, with the YAML parser inside it", () => {
    const build = spawnSync(process.execPath, ["scripts/build.ts", bundle], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(build.status, 0, build.stderr);
    const ok = spawnSync(process.execPath, [bundle, "check"], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Default profile: opus-api/);

    const missing = spawnSync(process.execPath, [bundle, "check"], {
      cwd: work,
      env: { ...env, ANTHROPIC_API_KEY: "" },
      encoding: "utf8",
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ANTHROPIC_API_KEY/);
  });
});

/** The setup measured on 13cc74e (review of #19): a default that can start and a step's own profile. */
function measuredSetup(own: string): string {
  return `version: 1
profiles:
  good: { provider: claude, model: m, account: secret:KEY_A }
  other: { provider: codex, model: m, account: secret:KEY_B }
  nokey: { provider: claude, model: m, account: secret:KEY_MISSING }
allowed: { local: [good, other, nokey] }
default: { local: good }
steps:
${own}`;
}

/** The lines after `Place:` and `Setup:`. */
function profileLines(stdout: string): string[] {
  return stdout.trimEnd().split("\n").slice(2);
}

const GOOD_BLOCK = (steps: string) => [
  "Default profile: good (provider claude, model m)",
  `Steps: ${steps}`,
  "Account: secret:KEY_A",
  "Can start without a human: yes, KEY_A is set and claude is on PATH",
];

describe("winch check answers for every profile a step would use (#21)", () => {
  const env = () => ({ KEY_A: "a", KEY_B: "b", PATH: binWith("claude") });

  it("says the step's own profile cannot start when its provider has no launch adapter, and exits 1", async () => {
    const { work } = reposWith(measuredSetup("  plan: { local: other }\n"));
    const result = await check(work, env());
    assert.equal(result.code, 1);
    assert.deepEqual(profileLines(result.stdout), [
      ...GOOD_BLOCK("plan-review, phase, review, fix"),
      "Profile: other (provider codex, model m)",
      "Steps: plan",
      "Account: secret:KEY_B",
      "Can start without a human: no",
    ]);
    assert.equal(
      result.stderr,
      'winch check: profile "other" uses provider codex, which has no launch adapter\n',
    );
  });

  it("says the step's own profile cannot start when its key variable is not set, and exits 1", async () => {
    const { work } = reposWith(measuredSetup("  plan: { local: nokey }\n"));
    const result = await check(work, env());
    assert.equal(result.code, 1);
    assert.deepEqual(profileLines(result.stdout), [
      ...GOOD_BLOCK("plan-review, phase, review, fix"),
      "Profile: nokey (provider claude, model m)",
      "Steps: plan",
      "Account: secret:KEY_MISSING",
      "Can start without a human: no",
    ]);
    assert.equal(
      result.stderr,
      "winch check: the environment variable KEY_MISSING is not set or is empty\n",
    );
  });

  it("gives one reason for each profile that cannot start, in the order of the lines", async () => {
    const { work } = reposWith(
      measuredSetup(
        "  plan: { local: other }\n  review: { local: nokey }\n  fix: { local: nokey }\n",
      ),
    );
    const result = await check(work, env());
    assert.equal(result.code, 1);
    assert.deepEqual(
      profileLines(result.stdout).filter((line) =>
        /^(Default profile|Profile|Steps):/.test(line),
      ),
      [
        "Default profile: good (provider claude, model m)",
        "Steps: plan-review, phase",
        "Profile: other (provider codex, model m)",
        "Steps: plan",
        "Profile: nokey (provider claude, model m)",
        "Steps: review, fix",
      ],
    );
    assert.equal(
      result.stderr,
      [
        'winch check: profile "other" uses provider codex, which has no launch adapter',
        "winch check: the environment variable KEY_MISSING is not set or is empty",
        "",
      ].join("\n"),
    );
  });

  it("passes when every profile the steps would use can start, each listed once with its steps", async () => {
    const { work } = reposWith(MAIN_SETUP);
    const result = await check(work, {
      CI: "true",
      ANTHROPIC_API_KEY: "test-value",
      OPENROUTER_API_KEY: "test-value",
      PATH: binWith("claude"),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(profileLines(result.stdout), [
      "Default profile: opus-api (provider claude, model claude-opus-5-5, effort high)",
      "Steps: plan, plan-review, phase, fix",
      "Account: secret:ANTHROPIC_API_KEY",
      "Can start without a human: yes, ANTHROPIC_API_KEY is set and claude is on PATH",
      "Profile: or-review (provider openrouter, model anthropic/claude-haiku-5.5)",
      "Steps: review",
      "Account: secret:OPENROUTER_API_KEY",
      "Can start without a human: yes, OPENROUTER_API_KEY is set and claude is on PATH",
    ]);
  });

  it("fails on CI for the step's own profile when only the default can start", async () => {
    const { work } = reposWith(MAIN_SETUP);
    const result = await check(work, {
      CI: "true",
      ANTHROPIC_API_KEY: "test-value",
      PATH: binWith("claude"),
    });
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      "winch check: the environment variable OPENROUTER_API_KEY is not set or is empty\n",
    );
  });

  it("does not count a fallback, which no step starts", async () => {
    const { work } = reposWith(
      measuredSetup("  plan: { local: good, fallback: nokey }\n"),
    );
    const result = await check(work, env());
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      profileLines(result.stdout),
      GOOD_BLOCK("plan, plan-review, phase, review, fix"),
    );
  });

  it("leaves out a default that no step uses", async () => {
    const own = STEP_NAMES.map((step) => `  ${step}: { local: good }\n`).join(
      "",
    );
    const { work } = reposWith(
      measuredSetup(own).replace(
        "default: { local: good }",
        "default: { local: nokey }",
      ),
    );
    const result = await check(work, env());
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(profileLines(result.stdout), [
      "Profile: good (provider claude, model m)",
      "Steps: plan, plan-review, phase, review, fix",
      "Account: secret:KEY_A",
      "Can start without a human: yes, KEY_A is set and claude is on PATH",
    ]);
  });

  it("fails when a step would fall back on a default the place does not set", async () => {
    const { work } = reposWith(
      measuredSetup("  plan: { local: good }\n").replace(
        "default: { local: good }\n",
        "",
      ),
    );
    const result = await check(work, env());
    assert.equal(result.code, 1);
    assert.deepEqual(profileLines(result.stdout), [
      "Profile: good (provider claude, model m)",
      "Steps: plan",
      "Account: secret:KEY_A",
      "Can start without a human: yes, KEY_A is set and claude is on PATH",
    ]);
    assert.equal(result.stderr, "winch check: default.local is not set\n");
  });

  it("gives the reason of a step whose profile cannot be resolved before the reasons of the blocks", async () => {
    const { work } = reposWith(
      measuredSetup("  plan: { local: nokey }\n").replace(
        "default: { local: good }\n",
        "",
      ),
    );
    const result = await check(work, env());
    assert.equal(result.code, 1);
    assert.deepEqual(profileLines(result.stdout), [
      "Profile: nokey (provider claude, model m)",
      "Steps: plan",
      "Account: secret:KEY_MISSING",
      "Can start without a human: no",
    ]);
    assert.equal(
      result.stderr,
      [
        "winch check: default.local is not set",
        "winch check: the environment variable KEY_MISSING is not set or is empty",
        "",
      ].join("\n"),
    );
  });

  it("still checks the profile of a step that comes after one whose profile cannot be resolved", async () => {
    const { work } = reposWith(
      measuredSetup("  review: { local: nokey }\n").replace(
        "default: { local: good }\n",
        "",
      ),
    );
    const result = await check(work, env());
    assert.equal(result.code, 1);
    assert.deepEqual(profileLines(result.stdout), [
      "Profile: nokey (provider claude, model m)",
      "Steps: review",
      "Account: secret:KEY_MISSING",
      "Can start without a human: no",
    ]);
    assert.equal(
      result.stderr,
      [
        "winch check: default.local is not set",
        "winch check: the environment variable KEY_MISSING is not set or is empty",
        "",
      ].join("\n"),
    );
  });

  it("answers for the profile winch step resolves for each step", () => {
    const setup = parseSetup(
      measuredSetup("  plan: { local: other }\n  review: { local: nokey }\n"),
    );
    const { profiles, failures } = profilesInUse(setup, "local");
    assert.deepEqual(failures, []);
    for (const step of STEP_NAMES) {
      const used = profiles.find((entry) => entry.steps.includes(step));
      assert.equal(used?.name, resolveProfile(setup, step, "local").name, step);
    }
  });
});

/** A secret account for each adapter; `KEYS` sets both variables. */
const AGENT_SETUP = `version: 1
profiles:
  api: { provider: claude, model: m, account: secret:ANTHROPIC_API_KEY }
  or: { provider: openrouter, model: m, account: secret:OPENROUTER_API_KEY }
allowed: { local: [api, or], ci: [api, or] }
default: { local: api, ci: api }
`;
const KEYS = {
  ANTHROPIC_API_KEY: "test-value",
  OPENROUTER_API_KEY: "test-value",
};

describe("winch check looks for the agent's command on PATH (#21)", () => {
  for (const [provider, setup, key] of [
    ["claude", AGENT_SETUP, "ANTHROPIC_API_KEY"],
    [
      "openrouter",
      AGENT_SETUP.replaceAll("local: api, ci: api", "local: or, ci: or"),
      "OPENROUTER_API_KEY",
    ],
  ] as const) {
    it(`fails for a secret:NAME account of ${provider} when claude is not on PATH, locally and on CI`, async () => {
      const { work } = reposWith(setup);
      for (const place of [{}, { CI: "true" }]) {
        // A PATH that holds another provider's command, never claude's.
        const result = await check(work, {
          ...KEYS,
          ...place,
          PATH: binWith("codex"),
        });
        assert.equal(result.code, 1);
        assert.match(
          result.stdout,
          new RegExp(`^Account: secret:${key}$`, "m"),
        );
        assert.match(result.stdout, /^Can start without a human: no$/m);
        assert.equal(result.stderr, "winch check: claude is not on PATH\n");
      }
    });

    it(`confirms a secret:NAME account of ${provider} with claude on PATH`, async () => {
      const { work } = reposWith(setup);
      const result = await check(work, { ...KEYS, PATH: binWith("claude") });
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stdout,
        new RegExp(
          `^Can start without a human: yes, ${key} is set and claude is on PATH$`,
          "m",
        ),
      );
    });
  }

  it("fails with the reason winch step's launch gives", async () => {
    const { work } = reposWith(AGENT_SETUP);
    const result = await check(work, { ...KEYS, PATH: "" });
    const launched = await new ClaudeLauncher().launch({
      cwd: work,
      prompt: "never sent",
      profile: {
        provider: "claude",
        model: "m",
        effort: null,
        account: { kind: "secret", name: "ANTHROPIC_API_KEY" },
      },
      tools: ["files"],
      commands: [],
      readDirs: [],
      vars: {},
      env: { ...KEYS, PATH: binWith("codex") },
    });
    assert.equal(launched.exitCode, null);
    assert.equal(launched.launchError, "claude is not on PATH");
    assert.equal(result.stderr, `winch check: ${launched.launchError}\n`);
  });

  it("looks for the command the provider's launch adapter starts", async () => {
    const { work } = reposWith(AGENT_SETUP);
    const launcher: LaunchAdapter = {
      command: "my-agent",
      accountRefusal: () => null,
      commandRefusal: () => null,
      launch: () => assert.fail("winch check never starts an agent"),
    };
    const missing = await check(
      work,
      { ...KEYS, PATH: binWith("claude") },
      { claude: launcher },
    );
    assert.equal(missing.code, 1);
    assert.equal(missing.stderr, "winch check: my-agent is not on PATH\n");
    const found = await check(
      work,
      { ...KEYS, PATH: binWith("my-agent") },
      { claude: launcher },
    );
    assert.equal(found.code, 0, found.stderr);
    assert.match(
      found.stdout,
      /^Can start without a human: yes, ANTHROPIC_API_KEY is set and my-agent is on PATH$/m,
    );
  });

  // The layouts in which "confirms a secret:NAME account on CI when the variable is set" and
  // the openrouter "confirms the profile when the key's variable is set" said yes before #21.
  for (const [name, setup] of [
    ["claude", MAIN_SETUP],
    ["openrouter", OPENROUTER_ON_CI],
  ] as const) {
    it(`says no on CI with the key set and an empty PATH, which holds no claude (${name})`, async () => {
      const { work } = reposWith(setup);
      const result = await check(work, { CI: "true", ...KEYS, PATH: "" });
      assert.equal(result.code, 1);
      assert.match(result.stdout, /^Can start without a human: no$/m);
      assert.doesNotMatch(result.stdout, /Can start without a human: yes/);
      assert.equal(result.stderr, "winch check: claude is not on PATH\n");
    });
  }

  it("names the command once for a subscription, whose command is the agent's", async () => {
    const { work } = reposWith(MAIN_SETUP);
    const result = await check(work, { PATH: binWith("claude") });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /^Can start without a human: yes, claude is on PATH$/m,
    );
  });
});
