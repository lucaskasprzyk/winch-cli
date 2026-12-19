import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lookup } from "../src/check.ts";
import { defaultLaunchers } from "../src/launch/adapters.ts";
import {
  bindingReview,
  DEFAULT_VISION_PATH,
  journalOnBranch,
  loadSetup,
  loadSetupFromRemote,
  parseSetup,
  resolveProfile,
  SETUP_PATH,
  SetupError,
} from "../src/setup.ts";
import { STEP_NAMES, STEPS } from "../src/steps.ts";
import { SIGNALS } from "../src/tracker/contract.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
});
function reposWith(files: Record<string, string>, branch?: string): Repos {
  const r = makeRepos(files, branch);
  repos.push(r);
  return r;
}

function rejects(text: string, message: RegExp): void {
  assert.throws(
    () => parseSetup(text),
    (error: unknown) =>
      error instanceof SetupError && message.test(error.message),
  );
}

describe("loadSetup", () => {
  it("returns the default branch's setup and commit, not the item branch's", () => {
    const { work } = reposWith({ [SETUP_PATH]: MAIN_SETUP });
    const mainCommit = git(work, "rev-parse", "origin/main");

    git(work, "switch", "--quiet", "-c", "winch/7-item");
    const loosened = MAIN_SETUP.replace(
      "allowed: { local: [opus-sub], ci: [opus-api, or-review, cx-review] }",
      "allowed: { local: [opus-sub, opus-api], ci: [opus-api, or-review, cx-review, opus-sub] }",
    ).replace(
      "default: { local: opus-sub, ci: opus-api }",
      "default: { local: opus-api, ci: opus-sub }",
    );
    assert.notEqual(loosened, MAIN_SETUP);
    writeFile(join(work, SETUP_PATH), loosened);
    git(
      work,
      "commit",
      "--quiet",
      "-am",
      "Loosen the setup on the item branch",
    );
    const itemCommit = git(work, "rev-parse", "HEAD");
    writeFile(join(work, SETUP_PATH), `${loosened}# uncommitted\n`);

    const loaded = loadSetup(work, { env: gitEnv });
    assert.equal(loaded.ref, "origin/main");
    assert.equal(loaded.commit, mainCommit);
    assert.notEqual(loaded.commit, itemCommit);
    assert.deepEqual(loaded.setup.default, {
      local: "opus-sub",
      ci: "opus-api",
    });
    assert.deepEqual(loaded.setup.allowed.ci, [
      "opus-api",
      "or-review",
      "cx-review",
    ]);
  });

  it("follows the default branch the remote names", () => {
    const { work } = reposWith({ [SETUP_PATH]: MAIN_SETUP }, "trunk");
    const loaded = loadSetup(work, { env: gitEnv });
    assert.equal(loaded.ref, "origin/trunk");
    assert.equal(loaded.commit, git(work, "rev-parse", "origin/trunk"));
  });

  it("does not guess the default branch when the clone has not recorded it, and says how to record it", () => {
    const { work } = reposWith({ [SETUP_PATH]: MAIN_SETUP }, "trunk");
    git(work, "remote", "set-head", "origin", "--delete");
    assert.throws(
      () => loadSetup(work, { env: gitEnv }),
      (error: Error) =>
        /refs\/remotes\/origin\/HEAD is missing/.test(error.message) &&
        /run "git remote set-head origin --auto"/.test(error.message) &&
        !/origin\/main/.test(error.message),
    );
    git(work, "remote", "set-head", "origin", "--auto");
    assert.equal(loadSetup(work, { env: gitEnv }).ref, "origin/trunk");
  });

  it("reads the remote's default branch, not a remote-tracking ref moved in the clone", () => {
    const { origin, work } = reposWith({ [SETUP_PATH]: MAIN_SETUP });
    git(work, "switch", "--quiet", "-c", "loose");
    writeFile(
      join(work, SETUP_PATH),
      MAIN_SETUP.replace("ci: opus-api }", "ci: or-review }"),
    );
    git(work, "commit", "--quiet", "-am", "Loosen");
    git(work, "update-ref", "refs/remotes/origin/main", "HEAD");

    assert.equal(
      loadSetup(work, { env: gitEnv }).setup.default.ci,
      "or-review",
    );
    const fresh = loadSetupFromRemote(work, { env: gitEnv });
    assert.equal(fresh.commit, git(origin, "rev-parse", "main"));
    assert.equal(fresh.setup.default.ci, "opus-api");
    assert.equal(git(work, "rev-parse", "origin/main"), fresh.commit);
  });

  it("names a directory that does not exist instead of blaming PATH", () => {
    const missing = join(reposWith({}).root, "no-such-dir");
    for (const load of [loadSetup, loadSetupFromRemote]) {
      assert.throws(
        () => load(missing, { env: gitEnv }),
        (error: Error) =>
          error.message === `${missing} is not a directory` &&
          !/PATH/.test(error.message),
      );
    }
  });

  it("keeps git's reason when git cannot open the repository", () => {
    const { work } = reposWith({ [SETUP_PATH]: MAIN_SETUP });
    git(work, "config", "core.repositoryformatversion", "99");
    assert.throws(
      () => loadSetup(work, { env: gitEnv }),
      /^GitError: git cannot open the repository in .*: fatal: Expected git repo version <= 1, found 99/,
    );
  });

  it("keeps git's reason when the remote cannot be asked", () => {
    const { root, work } = reposWith({ [SETUP_PATH]: MAIN_SETUP });
    git(work, "remote", "set-url", "origin", join(root, "gone.git"));
    assert.throws(
      () => loadSetupFromRemote(work, { env: gitEnv }),
      /cannot ask origin for its default branch: fatal: .*gone\.git' does not appear to be a git repository/,
    );
  });

  it("fails when the default branch has no setup file, even if the working tree has one", () => {
    const { work } = reposWith({});
    writeFile(join(work, SETUP_PATH), MAIN_SETUP);
    assert.throws(
      () => loadSetup(work, { env: gitEnv }),
      /\.winch\/setup\.yaml does not exist on origin\/main/,
    );
  });
});

describe("validation", () => {
  it("rejects an unknown top-level key by name", () => {
    rejects(
      `${MAIN_SETUP}budget: 5\n`,
      /unknown key "budget" in the top level/,
    );
  });

  it("rejects an unknown key inside an acted-on section by name", () => {
    rejects(
      MAIN_SETUP.replace(
        "account: subscription }",
        "account: subscription, temperature: 1 }",
      ),
      /unknown key "temperature" in profiles\.opus-sub/,
    );
    rejects(
      `${MAIN_SETUP}limits: { rounds: 3, retries: 2 }\n`,
      /unknown key "retries" in limits/,
    );
    rejects(
      MAIN_SETUP.replace(
        "review: { ci: or-review }",
        "review: { cloud: or-review }",
      ),
      /unknown key "cloud" in steps\.review/,
    );
    rejects(
      `${MAIN_SETUP}tracker: { owner: me }\n`,
      /unknown key "owner" in tracker/,
    );
    rejects(
      `${MAIN_SETUP}tracker: { signals: { done: { label: x } } }\n`,
      /unknown key "done" in tracker\.signals/,
    );
  });

  it("keeps the sections it does not act on, whatever they hold", () => {
    const setup = parseSetup(
      `${MAIN_SETUP}product: { kind: cli, extra: 1 }\nmerge: auto\ntracker: { stage: epic }\n`,
    );
    assert.deepEqual(setup.kept, { product: { kind: "cli", extra: 1 } });
    assert.equal(setup.merge, "auto");
    assert.deepEqual(setup.tracker.kept, { stage: "epic" });
  });

  it("reads merge as manual or auto, manual when left out, and refuses any other value (#68)", () => {
    assert.equal(parseSetup(MAIN_SETUP).merge, "manual");
    assert.equal(parseSetup(`${MAIN_SETUP}merge: manual\n`).merge, "manual");
    assert.equal(parseSetup(`${MAIN_SETUP}merge: auto\n`).merge, "auto");
    for (const [given, said] of [
      ["person", '"person"'],
      ["Auto", '"Auto"'],
      ["true", "true"],
      ["", "null"],
      ["[auto]", '["auto"]'],
    ] as const) {
      assert.throws(
        () => parseSetup(`${MAIN_SETUP}merge: ${given}\n`),
        (error: Error) =>
          error.message === `merge must be one of manual, auto, got ${said}`,
      );
    }
  });

  it("reads person-merges as a list of paths, empty when left out, and refuses a form it cannot use (#177)", () => {
    const list = (text: string) =>
      parseSetup(`${MAIN_SETUP}${text}`).personMerges;
    assert.deepEqual(list(""), []);
    assert.deepEqual(list("person-merges: []\n"), []);
    assert.deepEqual(
      list("person-merges: [templates/, .github/CODEOWNERS, package.json]\n"),
      [
        { entry: "templates/", path: "templates" },
        { entry: ".github/CODEOWNERS", path: ".github/CODEOWNERS" },
        { entry: "package.json", path: "package.json" },
      ],
    );
    const refused = (text: string, message: string) =>
      assert.throws(
        () => parseSetup(`${MAIN_SETUP}${text}`),
        (error: Error) => error.message === message,
      );
    refused(
      "person-merges: [a, 3]\n",
      "person-merges[1] must be a non-empty text, got 3",
    );
    refused(
      'person-merges: [""]\n',
      'person-merges[0] must be a non-empty text, got ""',
    );
    refused(
      'person-merges: [a, " b"]\n',
      'person-merges[1] must have no white space at its start or end, got " b"',
    );
    refused(
      'person-merges: ["b "]\n',
      'person-merges[0] must have no white space at its start or end, got "b "',
    );
    refused(
      "person-merges: [docs/*.md]\n",
      'person-merges[0] is not read as a pattern, so "*" is not allowed: list a directory to cover everything below it, got "docs/*.md"',
    );
    refused(
      "person-merges: [/etc]\n",
      'person-merges[0] must be relative to the repository root, not an absolute path, got "/etc"',
    );
    refused(
      "person-merges: [a/../b]\n",
      'person-merges[0] must name a file inside the repository, with no empty, "." or ".." part, got "a/../b"',
    );
    refused(
      "person-merges: [a//]\n",
      'person-merges[0] must name a file inside the repository, with no empty, "." or ".." part, got "a//"',
    );
    refused(
      "person-merges: [/]\n",
      'person-merges[0] must name a file inside the repository, with no empty, "." or ".." part, got "/"',
    );
    refused(
      "person-merges:\n",
      "person-merges must be a list of paths, got null (leave the key out instead)",
    );
    refused(
      "person-merges: templates/\n",
      'person-merges must be a list of paths, got "templates/"',
    );
    // Validated whatever merge says.
    refused(
      "merge: manual\nperson-merges: [a b, 1]\n",
      "person-merges[1] must be a non-empty text, got 1",
    );
  });

  it("reads metrics.ci as winch-metrics or file, the branch when left out, and refuses anything else (#71)", () => {
    const ci = (text: string) => parseSetup(`${MAIN_SETUP}${text}`).metrics.ci;
    assert.equal(ci(""), "winch-metrics");
    assert.equal(ci("metrics: {}\n"), "winch-metrics");
    assert.equal(ci("metrics: { ci: }\n"), "winch-metrics");
    assert.equal(ci("metrics: { ci: winch-metrics }\n"), "winch-metrics");
    assert.equal(ci("metrics: { ci: file }\n"), "file");
    for (const [given, said] of [
      ["another-branch", '"another-branch"'],
      ["File", '"File"'],
      ["false", "false"],
      ["[file]", '["file"]'],
    ] as const) {
      assert.throws(
        () => parseSetup(`${MAIN_SETUP}metrics: { ci: ${given} }\n`),
        (error: Error) =>
          error.message ===
          `metrics.ci must be one of winch-metrics, file, got ${said}`,
      );
    }
    rejects(`${MAIN_SETUP}metrics:\n`, /metrics/);
    rejects(`${MAIN_SETUP}metrics: file\n`, /metrics/);
    rejects(`${MAIN_SETUP}metrics: { local: file }\n`, /metrics\.local|local/);
  });

  it("collects the journal on the branch only on CI (#71)", () => {
    const setup = parseSetup(MAIN_SETUP);
    assert.equal(journalOnBranch(setup, "ci"), true);
    assert.equal(journalOnBranch(setup, "local"), false);
    const file = parseSetup(`${MAIN_SETUP}metrics: { ci: file }\n`);
    assert.equal(journalOnBranch(file, "ci"), false);
  });

  it("reads checks as a list of commands and limits.check-seconds with its default (#41)", () => {
    assert.deepEqual(parseSetup(MAIN_SETUP).checks, []);
    assert.equal(parseSetup(MAIN_SETUP).limits.checkSeconds, 600);
    assert.equal(
      parseSetup(`${MAIN_SETUP}limits: { check-seconds: null }\n`).limits
        .checkSeconds,
      600,
    );
    const setup = parseSetup(
      `${MAIN_SETUP}checks: [npm test, "npm run lint -- --max-warnings 0"]\nlimits: { check-seconds: 90 }\n`,
    );
    assert.deepEqual(setup.checks, [
      "npm test",
      "npm run lint -- --max-warnings 0",
    ]);
    assert.equal(setup.limits.checkSeconds, 90);
    assert.equal(
      parseSetup(`${MAIN_SETUP}limits: { check-seconds: 2147483 }\n`).limits
        .checkSeconds,
      2147483,
    );
    assert.equal(Object.hasOwn(setup.kept, "checks"), false);
    for (const [text, error] of [
      ["checks: npm test", /^checks must be a list of commands$/m],
      ["checks:", /^checks must be a list of commands, got null/m],
      ["checks: [npm test, '']", /^checks\[1\] must be a non-empty string$/m],
      ['checks: ["  "]', /^checks\[0\] must be a non-empty string$/m],
      ["checks: [[npm, test]]", /^checks\[0\] must be a non-empty string$/m],
      ['checks: ["a\\0b"]', /^checks\[0\] holds a NUL character$/m],
      [
        "limits: { check-seconds: 0 }",
        /^limits\.check-seconds must be a whole number of at least 1$/m,
      ],
      [
        "limits: { check-seconds: 1.5 }",
        /^limits\.check-seconds must be a whole number of at least 1$/m,
      ],
      [
        "limits: { check-seconds: 2147484 }",
        /^limits\.check-seconds must be at most 2147483 \(about 24 days\), got 2147484$/m,
      ],
    ] as const) {
      rejects(`${MAIN_SETUP}${text}\n`, error);
    }
  });

  it("reads tracker.allowed as the names that may start runs on CI (#7)", () => {
    assert.deepEqual(parseSetup(MAIN_SETUP).tracker.allowed, []);
    assert.deepEqual(
      parseSetup(`${MAIN_SETUP}tracker:\n  allowed:\n`).tracker.allowed,
      [],
    );
    const setup = parseSetup(
      `${MAIN_SETUP}tracker:\n  allowed: [alice, "winch-author-lab[bot]"]\n  stage: epic\n`,
    );
    assert.deepEqual(setup.tracker.allowed, ["alice", "winch-author-lab[bot]"]);
    assert.deepEqual(setup.tracker.kept, { stage: "epic" });
    rejects(
      `${MAIN_SETUP}tracker: { allowed: alice }\n`,
      /^tracker\.allowed must be a list of names of the tracker's users$/m,
    );
    rejects(
      `${MAIN_SETUP}tracker: { allowed: [alice, 7, ""] }\n`,
      /^tracker\.allowed\[1\] must be a non-empty string\ntracker\.allowed\[2\] must be a non-empty string$/m,
    );
  });

  it("refuses a name of tracker.allowed with white space at either end, naming it (#65)", () => {
    for (const name of ["alice ", " alice", "\\talice", "alice\\u00a0"]) {
      rejects(
        `${MAIN_SETUP}tracker: { allowed: [bob, "${name}"] }\n`,
        new RegExp(
          `^tracker\\.allowed names ${JSON.stringify(JSON.parse(`"${name}"`)).replaceAll("\\", "\\\\")}, which has white space at an end`,
          "m",
        ),
      );
    }
  });

  it("requires version 1", () => {
    rejects(MAIN_SETUP.replace("version: 1\n", ""), /version is missing/);
    rejects(
      MAIN_SETUP.replace("version: 1", "version: 2"),
      /version must be 1/,
    );
  });

  it("accepts only subscription or secret:NAME as an account", () => {
    rejects(
      MAIN_SETUP.replace("secret:ANTHROPIC_API_KEY", "sk-ant-123"),
      /profiles\.opus-api\.account must be "subscription" or "secret:NAME"/,
    );
  });

  it("rejects a profile name that is not defined", () => {
    rejects(
      MAIN_SETUP.replace("ci: opus-api }", "ci: opus-xl }"),
      /default\.ci names the unknown profile "opus-xl"/,
    );
  });

  it("rejects text that is not YAML", () => {
    rejects("version: [1\n", /not valid YAML/);
  });

  it("accepts the documented example", () => {
    const setup = parseSetup(
      readFileSync(join(root, "docs/setup.example.yaml"), "utf8"),
    );
    assert.deepEqual(
      [...setup.profiles.keys()],
      ["opus-sub", "opus-api", "or-review"],
    );
    assert.deepEqual(setup.default, { local: "opus-sub", ci: "opus-api" });
    assert.deepEqual(setup.tracker.signals.ready, { label: "winch:ready" });
    assert.deepEqual(setup.tracker.allowed, ["your-login"]);
    assert.deepEqual(setup.limits, {
      rounds: 3,
      fixAttempts: 2,
      budgetUsd: 10,
      checkSeconds: 600,
    });
    assert.deepEqual(setup.checks, ["npm test", "npm run lint"]);
    assert.equal(Object.hasOwn(setup.kept, "checks"), false);
  });

  it("names in the documented example only profiles a launch adapter starts (#22)", () => {
    const setup = parseSetup(
      readFileSync(join(root, "docs/setup.example.yaml"), "utf8"),
    );
    const launchers = defaultLaunchers();
    for (const [name, profile] of setup.profiles) {
      const launcher = lookup(launchers, profile.provider);
      assert.ok(launcher !== undefined, `${name}: ${profile.provider}`);
      assert.equal(launcher.accountRefusal(profile.account), null, name);
    }
    assert.equal(setup.profiles.get("or-review")?.provider, "openrouter");
  });
});

describe("validation after the review of main (#17)", () => {
  it("refuses an account that names a variable holding winch's own GitHub token", () => {
    for (const name of [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "gh_token",
      "GitHub_Token",
    ]) {
      rejects(
        MAIN_SETUP.replace("secret:ANTHROPIC_API_KEY", `secret:${name}`),
        new RegExp(
          `profiles\\.opus-api\\.account names ${name}, which holds winch's own GitHub token`,
        ),
      );
    }
  });

  it("ends a cyclic alias anywhere in the file in a setup error that names the key", () => {
    const cases: [string, RegExp][] = [
      [
        "version: &a [*a]\n",
        /^version\[0\] is a YAML alias of a node that holds it$/,
      ],
      [
        `${MAIN_SETUP}tracker: &t { tool: *t }\n`,
        /^tracker\.tool is a YAML alias/,
      ],
      [
        `${MAIN_SETUP}product: &p { kind: [*p] }\n`,
        /^product\.kind\[0\] is a YAML alias/,
      ],
      [
        MAIN_SETUP.replace(
          "  or-review:",
          "  loop: &l { provider: claude, model: *l, account: subscription }\n  or-review:",
        ),
        /^profiles\.loop\.model is a YAML alias/,
      ],
    ];
    for (const [text, message] of cases) rejects(text, message);
  });

  it("accepts an alias that is shared, not cyclic", () => {
    const setup = parseSetup(
      MAIN_SETUP.replace(
        "allowed: { local: [opus-sub], ci: [opus-api, or-review, cx-review] }",
        "allowed: { local: &both [opus-sub, opus-api, or-review], ci: *both }",
      ),
    );
    assert.deepEqual(setup.allowed.local, setup.allowed.ci);
  });

  it("refuses null for a section and names the section", () => {
    for (const section of [
      "profiles",
      "allowed",
      "default",
      "steps",
      "limits",
      "tracker",
    ]) {
      rejects(
        `version: 1\n${section}: null\n`,
        new RegExp(`^${section} must be a mapping, got null`, "m"),
      );
    }
    rejects(
      `${MAIN_SETUP}tracker: { signals: null }\n`,
      /^tracker\.signals must be a mapping, got null/m,
    );
    // Left out, a section keeps its default.
    assert.equal(parseSetup("version: 1\n").profiles.size, 0);
  });

  it("looks a name up among the names the setup declares, never among inherited ones", () => {
    rejects(
      MAIN_SETUP.replace(
        "default: { local: opus-sub",
        "default: { local: constructor",
      ),
      /default\.local names the unknown profile "constructor"/,
    );
    rejects(
      `${MAIN_SETUP}  toString: { local: opus-sub }\n`,
      /unknown key "toString" in steps/,
    );
    rejects(
      `${MAIN_SETUP}tracker: { signals: { toString: { label: x } } }\n`,
      /unknown key "toString" in tracker\.signals/,
    );
  });

  it("refuses a step name that no step has, and accepts every step winch runs", () => {
    rejects(
      MAIN_SETUP.replace(
        "review: { ci: or-review }",
        "reveiw: { ci: or-review }",
      ),
      /unknown key "reveiw" in steps/,
    );
    for (const step of Object.keys(STEPS))
      assert.ok(STEP_NAMES.includes(step), step);
  });

  it("accepts a profile for plan-review and fix under steps, and still refuses a misspelled one (#37)", () => {
    const named = MAIN_SETUP.replace(
      "review: { ci: or-review }",
      "review: { ci: or-review }\n  plan-review: { ci: or-review }\n  fix: { local: opus-sub }",
    );
    const setup = parseSetup(named);
    assert.deepEqual([...setup.steps.keys()], ["review", "plan-review", "fix"]);
    assert.equal(setup.steps.get("plan-review")?.ci, "or-review");
    assert.equal(setup.steps.get("fix")?.local, "opus-sub");
    for (const wrong of ["plan-reveiw", "fixes", "planreview"]) {
      rejects(
        named.replace("plan-review:", `${wrong}:`),
        new RegExp(`unknown key "${wrong}" in steps`),
      );
    }
  });

  it("compares every profile name with allowed for the place where it is used", () => {
    rejects(
      MAIN_SETUP.replace("ci: opus-api }", "ci: opus-sub }"),
      /default\.ci names the profile "opus-sub", which allowed\.ci does not list/,
    );
    rejects(
      MAIN_SETUP.replace(
        "review: { ci: or-review }",
        "review: { local: opus-api }",
      ),
      /steps\.review\.local names the profile "opus-api", which allowed\.local does not list/,
    );
    rejects(
      MAIN_SETUP.replace(
        "review: { ci: or-review }",
        "review: { ci: or-review, fallback: opus-sub }",
      ),
      /steps\.review\.fallback names the profile "opus-sub", which allowed\.ci does not list/,
    );
    rejects(
      MAIN_SETUP.replace(
        "review: { ci: or-review }",
        "review: { fallback: opus-api }",
      ),
      /steps\.review\.fallback stands in for the step's own profile, but steps\.review names none/,
    );
    const setup = parseSetup(
      MAIN_SETUP.replace(
        "review: { ci: or-review }",
        "review: { ci: or-review, fallback: opus-api }",
      ),
    );
    assert.equal(setup.steps.get("review")?.fallback, "opus-api");
  });
});

describe("paths.vision (#36)", () => {
  it("defaults to docs/vision.md and keeps the other keys of paths as written", () => {
    assert.equal(parseSetup(MAIN_SETUP).paths.vision, DEFAULT_VISION_PATH);
    assert.equal(DEFAULT_VISION_PATH, "docs/vision.md");
    assert.equal(
      parseSetup(`${MAIN_SETUP}paths: { vision: null }\n`).paths.vision,
      "docs/vision.md",
    );
    const setup = parseSetup(
      `${MAIN_SETUP}paths: { vision: notes/VISION.md, topics: [a, b], archive: null }\n`,
    );
    assert.equal(setup.paths.vision, "notes/VISION.md");
    assert.deepEqual(setup.paths.kept, { topics: ["a", "b"], archive: null });
    assert.equal(Object.hasOwn(setup.kept, "paths"), false);
  });

  it("takes only a path inside the repository", () => {
    for (const [vision, message] of [
      [
        "/etc/passwd",
        "must be relative to the repository root, not an absolute path",
      ],
      [
        "C:/vision.md",
        "must be relative to the repository root, not an absolute path",
      ],
      [
        "../vision.md",
        'must name a file inside the repository, with no empty, "." or ".." part',
      ],
      [
        "docs/../../vision.md",
        'must name a file inside the repository, with no empty, "." or ".." part',
      ],
      [
        "./docs/vision.md",
        'must name a file inside the repository, with no empty, "." or ".." part',
      ],
      [
        "docs//vision.md",
        'must name a file inside the repository, with no empty, "." or ".." part',
      ],
      [
        "docs/",
        'must name a file inside the repository, with no empty, "." or ".." part',
      ],
      ["docs\\\\vision.md", "must use / between directories, not \\"],
      ["docs/\\tvision.md", "must not hold a control character"],
    ] as const) {
      assert.throws(
        () => parseSetup(`${MAIN_SETUP}paths: { vision: "${vision}" }\n`),
        (error: unknown) =>
          error instanceof SetupError &&
          error.message.startsWith(`paths.vision ${message}, got `),
        vision,
      );
    }
    rejects(
      `${MAIN_SETUP}paths: { vision: "" }\n`,
      /^paths\.vision must be a non-empty string$/m,
    );
    rejects(
      `${MAIN_SETUP}paths: { vision: [a] }\n`,
      /^paths\.vision must be a non-empty string$/m,
    );
  });

  it("acts on paths as a section: null and unknown keys are errors", () => {
    rejects(
      `${MAIN_SETUP}paths: null\n`,
      /^paths must be a mapping, got null/m,
    );
    rejects(`${MAIN_SETUP}paths: [docs]\n`, /^paths must be a mapping$/m);
    rejects(
      `${MAIN_SETUP}paths: { visoin: x.md }\n`,
      /^unknown key "visoin" in paths$/m,
    );
  });
});

describe("the setup file's bytes (#36)", () => {
  it("are kept exactly as the default branch holds them", () => {
    const text = `# kept\r\n${MAIN_SETUP}\n\n`;
    const { work } = reposWith({ [SETUP_PATH]: text });
    const loaded = loadSetupFromRemote(work, { env: gitEnv });
    assert.deepEqual(loaded.bytes, Buffer.from(text));
  });

  it("must be a regular file on the default branch, never a link winch follows", () => {
    const {
      work,
      origin,
      root: dir,
    } = reposWith({ "elsewhere.yaml": MAIN_SETUP });
    const seed = join(dir, "link-seed");
    git(dir, "clone", "--quiet", origin, seed);
    mkdirSync(join(seed, ".winch"));
    symlinkSync("../elsewhere.yaml", join(seed, SETUP_PATH));
    git(seed, "add", "--all");
    git(seed, "commit", "--quiet", "-m", "Link the setup");
    git(seed, "push", "--quiet", "origin", "main");
    assert.throws(
      () => loadSetupFromRemote(work, { env: gitEnv }),
      /^SetupError: \.winch\/setup\.yaml on origin\/main at [0-9a-f]{40} is not a regular file: \.winch\/setup\.yaml is a symbolic link$/,
    );
  });
});

describe("resolveProfile", () => {
  const setup = parseSetup(MAIN_SETUP);

  it("lets a step's entry for the place beat the default", () => {
    assert.equal(resolveProfile(setup, "review", "ci").name, "or-review");
  });

  it("uses the place's default when the step has no entry for it", () => {
    assert.equal(resolveProfile(setup, "review", "local").name, "opus-sub");
    assert.equal(resolveProfile(setup, "plan", "ci").name, "opus-api");
  });

  it("still refuses a profile that is not allowed, in a setup that skipped validation", () => {
    const loose = { ...setup, allowed: { local: [], ci: ["opus-api"] } };
    assert.throws(
      () => resolveProfile(loose, "review", "local"),
      /profile "opus-sub" is not allowed on local \(allowed\.local: none\)/,
    );
    assert.throws(
      () => resolveProfile(loose, "review", "ci"),
      /profile "or-review" is not allowed on ci \(allowed\.ci: opus-api\)/,
    );
  });
});

describe("signals", () => {
  it("are declared once, in the tracker contract, and the setup uses that declaration", () => {
    const source = readFileSync(join(root, "src/setup.ts"), "utf8");
    assert.doesNotMatch(
      source,
      /^(export )?(const|type) (SIGNALS|SignalName|SignalMapping)\b/m,
    );
    assert.match(source, /from "\.\/tracker\/contract\.ts"/);
    const setup = parseSetup(MAIN_SETUP);
    assert.deepEqual(Object.keys(setup.tracker.signals), [...SIGNALS]);
  });

  it("refuse ready as a status while run or needs-human is a status, which would replace it", () => {
    for (const [others, named] of [
      ["run: { status: Doing }", "tracker.signals.run is a status"],
      [
        '"needs-human": { status: Waiting }',
        "tracker.signals.needs-human is a status",
      ],
      [
        'run: { status: Doing }, "needs-human": { status: Waiting }',
        "tracker.signals.run and tracker.signals.needs-human are statuses",
      ],
    ]) {
      assert.throws(
        () =>
          parseSetup(
            `${MAIN_SETUP}tracker: { signals: { ready: { status: Ready }, ${others} } }\n`,
          ),
        (error: Error) => {
          assert.ok(
            error.message.includes(
              `tracker.signals.ready must be a label while ${named}`,
            ),
            error.message,
          );
          return true;
        },
      );
    }
    // ready alone as a status, or every signal but ready, is a setup the take works with.
    const alone = parseSetup(
      `${MAIN_SETUP}tracker: { signals: { ready: { status: Ready } } }\n`,
    );
    assert.deepEqual(alone.tracker.signals.ready, { status: "Ready" });
    const others = parseSetup(
      `${MAIN_SETUP}tracker: { signals: { run: { status: Doing }, "needs-human": { status: Waiting } } }\n`,
    );
    assert.deepEqual(others.tracker.signals.ready, { label: "winch:ready" });
  });
});

describe("reviewer: whether the code review on CI is binding (#67)", () => {
  it("is advisory in both places when the setup leaves it out", () => {
    const setup = parseSetup(MAIN_SETUP);
    assert.deepEqual(setup.reviewer, {
      identity: null,
      weight: { local: "advisory", ci: "advisory" },
    });
    assert.equal(bindingReview(setup, "ci"), false);
    assert.equal(bindingReview(setup, "local"), false);
  });

  it("makes the review on CI binding under the identity it names, never the local one", () => {
    const setup = parseSetup(
      `${MAIN_SETUP}reviewer: { identity: "winch-reviewer[bot]", weight: { ci: binding } }\n`,
    );
    assert.deepEqual(setup.reviewer, {
      identity: "winch-reviewer[bot]",
      weight: { local: "advisory", ci: "binding" },
    });
    assert.equal(bindingReview(setup, "ci"), true);
    assert.equal(bindingReview(setup, "local"), false);
    assert.equal("reviewer" in setup.kept, false);
  });

  it("reads the form the example of 0.1.0 documented, a GitHub App by its slug", () => {
    const setup = parseSetup(
      `${MAIN_SETUP}reviewer: { identity: app:winch-reviewer, weight: { local: advisory, ci: binding } }\n`,
    );
    assert.equal(setup.reviewer.identity, "winch-reviewer[bot]");
    assert.equal(bindingReview(setup, "ci"), true);
  });

  it("refuses a binding local review, binding without an identity, another weight, an unknown key and a bad identity", () => {
    const cases: [string, RegExp][] = [
      [
        'reviewer: { identity: "r[bot]", weight: { local: binding } }',
        /reviewer\.weight\.local must be advisory/,
      ],
      [
        "reviewer: { weight: { ci: binding } }",
        /reviewer\.weight\.ci is binding, which needs reviewer\.identity/,
      ],
      [
        "reviewer: { weight: { ci: strict } }",
        /reviewer\.weight\.ci must be one of advisory, binding, got "strict"/,
      ],
      ["reviewer: { weight: { pr: binding } }", /reviewer\.weight/],
      ["reviewer: { name: x }", /reviewer/],
      ["reviewer: { weight: null }", /reviewer\.weight/],
      ['reviewer: { identity: "a b" }', /reviewer\.identity names the account/],
      [
        'reviewer: { identity: "app:" }',
        /reviewer\.identity names the account/,
      ],
      ['reviewer: { identity: "x:y" }', /reviewer\.identity names the account/],
    ];
    for (const [section, message] of cases) {
      rejects(`${MAIN_SETUP}${section}\n`, message);
    }
  });

  it("reads the documented example's reviewer", () => {
    const setup = parseSetup(
      readFileSync(join(root, "docs/setup.example.yaml"), "utf8"),
    );
    assert.deepEqual(setup.reviewer, {
      identity: "winch-reviewer[bot]",
      weight: { local: "advisory", ci: "advisory" },
    });
  });
});
