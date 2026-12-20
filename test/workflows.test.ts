import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { OWNER_RESERVED } from "../.github/workflows/review-guard.ts";

interface Step {
  id?: string;
  if?: string;
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
}

interface Job {
  name?: string;
  "runs-on"?: string;
  if?: string;
  needs?: string | string[];
  environment?: unknown;
  permissions?: unknown;
  env?: Record<string, unknown>;
  strategy?: { "fail-fast"?: boolean; matrix?: Record<string, unknown> };
  concurrency?: Record<string, unknown>;
  "timeout-minutes"?: unknown;
  steps: Step[];
}

interface Workflow {
  on: Record<string, unknown>;
  permissions?: unknown;
  env?: Record<string, unknown>;
  concurrency?: unknown;
  jobs: Record<string, Job>;
}

const root = new URL("../", import.meta.url);
const text = (path: string) => readFileSync(new URL(path, root), "utf8");
const load = (path: string) => parseYaml(text(path)) as Workflow;
const expression = (name: string) => `\${{ ${name} }}`;

const RELEASE = ".github/workflows/release.yml";
const CHECK = ".github/workflows/check.yml";
const CHECK_MACOS = ".github/workflows/check-macos.yml";
const TEMPLATE = "templates/winch.yml";
/** A setup whose CI profiles run Claude Code on the one engine key the template passes. */
const ANTHROPIC_ON_CI = `version: 1
profiles:
  opus-sub:   { provider: claude, model: claude-opus-5-5, effort: high, account: subscription }
  api-sonnet: { provider: claude, model: claude-sonnet-5-5, account: secret:ANTHROPIC_API_KEY }
  api-haiku:  { provider: claude, model: claude-haiku-5-5, account: secret:ANTHROPIC_API_KEY }
allowed: { local: [opus-sub], ci: [api-sonnet, api-haiku] }
default: { local: opus-sub, ci: api-sonnet }
`;
/** The conditions of the jobs after `run` that read how an earlier job ended (#76). */
const RESUME_IF = expression(
  "!cancelled() && ((needs.run.result == 'success' && needs.run.outputs.exit == '3') || (needs.review.result == 'success' && (needs.review.outputs.exit == '3' || needs.review.outputs.exit == '4')))",
);
/** Tells a person when `resume` did not send the next start. */
const RESUME_FAILED_IF = expression(
  "always() && needs.resume.result != 'success' && needs.resume.result != 'skipped'",
);
const PUBLISH_IF = expression(
  "!cancelled() && ((needs.run.result == 'success' && needs.run.outputs.exit == '5') || (needs.review.result == 'success' && needs.review.outputs.exit == '0' && needs.review.outputs.runs-asked == '' && needs.review.outputs.review == 'true'))",
);
const CONTINUE_IF = expression(
  "!cancelled() && needs.publish.result == 'success'",
);
const workflowFiles = [
  ...readdirSync(new URL(".github/workflows/", root))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => `.github/workflows/${name}`),
  TEMPLATE,
];

/** The checkout commit whose credential handling was measured (`.git/config` holds only `includeIf`). */
const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";

const scratch = mkdtempSync(join(tmpdir(), "winch-workflows-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const freshDir = () => mkdtempSync(join(scratch, "case-"));

interface GhAnswer {
  out?: string;
  err?: string;
  exit?: number;
}

/**
 * Runs a `run:` block the way a runner does when the step names no shell, with only the given
 * environment, Node, and a stand-in `gh` first on PATH that logs its arguments and gives `gh`'s answer.
 * With `claude`, a stand-in `claude` that is never started sits beside it, for the Claude Code
 * the step `Tools` installs, which no test runs.
 */
function shell(
  script: string,
  env: Record<string, string>,
  options: { cwd?: string; gh?: GhAnswer; claude?: boolean } = {},
) {
  const stub = freshDir();
  if (options.claude === true) {
    writeFileSync(join(stub, "claude"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(stub, "claude"), 0o755);
  }
  const log = join(stub, "gh.log");
  const answer = options.gh ?? {};
  writeFileSync(log, "");
  writeFileSync(
    join(stub, "out"),
    answer.out === undefined ? "" : `${answer.out}\n`,
  );
  writeFileSync(
    join(stub, "err"),
    answer.err === undefined ? "" : `${answer.err}\n`,
  );
  const gh = join(stub, "gh");
  writeFileSync(
    gh,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${log}'`,
      `cat '${join(stub, "out")}'`,
      `cat '${join(stub, "err")}' >&2`,
      `exit ${answer.exit ?? 0}`,
      "",
    ].join("\n"),
  );
  chmodSync(gh, 0o755);
  const run = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", script], {
    cwd: options.cwd ?? stub,
    env: {
      PATH: `${stub}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      ...env,
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { ...run, calls: readFileSync(log, "utf8") };
}

/** Marks a `run:` block that a test of this file executes; every other block is compared as text. */
const RUNS = "(run by a test)";

type Pin = [string, Record<string, unknown> | null, string | null];

/** Each step's name (or action), its `with:` map and its `run:` block, the block replaced by RUNS where expected so. */
function assertPins(job: Job, expected: Pin[]) {
  const actual = job.steps.map((candidate, index): Pin => {
    const label = candidate.name ?? candidate.uses?.split("@")[0] ?? "run";
    const run =
      candidate.run === undefined
        ? null
        : expected[index]?.[2] === RUNS
          ? RUNS
          : candidate.run.trim();
    return [label, candidate.with ?? null, run];
  });
  assert.deepEqual(actual, expected);
}

const showLayout = [
  `echo "TMPDIR=\${TMPDIR:-}"`,
  `echo "GIT_CONFIG_GLOBAL=\${GIT_CONFIG_GLOBAL:-}"`,
  `node -e 'const t = require("node:os").tmpdir(); console.log("os.tmpdir() " + t + ", real path " + require("node:fs").realpathSync(t))'`,
].join("\n");

const bash = (script: string, env: Record<string, string>) =>
  shell(script, env);

/** git that ignores the machine's configuration. */
const gitEnv = (home: string) => ({
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: home,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
});

function repository() {
  const dir = freshDir();
  const git = (...args: string[]) => {
    const run = spawnSync("git", args, {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", ...gitEnv(dir) },
      encoding: "utf8",
    });
    return { status: run.status, out: run.stdout.trim(), err: run.stderr };
  };
  assert.equal(git("init", "-q").status, 0);
  const commit = git("commit", "-q", "--allow-empty", "-m", "start");
  assert.equal(commit.status, 0, commit.err);
  return { dir, sha: git("rev-parse", "HEAD").out, git };
}

function step(job: Job, name: string): Step {
  const found = job.steps.find((candidate) => candidate.name === name);
  assert.ok(found, `no step named ${name}`);
  return found;
}

function runOf(job: Job, name: string): string {
  const run = step(job, name).run;
  assert.equal(typeof run, "string", name);
  return run as string;
}

function indexOfRun(job: Job, run: string): number {
  return job.steps.findIndex((candidate) => candidate.run?.trim() === run);
}

describe("the shell that runs a block", () => {
  // Every block but the one that asks finds claude only where the machine has it (#21).
  it("puts a stand-in claude beside gh only when the block asks for it", () => {
    const list = 'ls "$(dirname "$(command -v gh)")"';
    for (const [claude, expected] of [
      [undefined, false],
      [false, false],
      [true, true],
    ] as const) {
      const run = shell(list, {}, claude === undefined ? {} : { claude });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(
        run.stdout.split("\n").includes("claude"),
        expected,
        String(claude),
      );
    }
  });
});

describe("every workflow and the template", () => {
  const files = workflowFiles.map((path) => ({ path, workflow: load(path) }));

  it("pins every action to a full commit, the same commit in every file", () => {
    const pins = new Map<string, Set<string>>();
    for (const { path, workflow } of files) {
      for (const job of Object.values(workflow.jobs)) {
        for (const candidate of job.steps) {
          if (candidate.uses === undefined) continue;
          const match = /^([\w.-]+\/[\w./-]+)@([0-9a-f]{40})$/.exec(
            candidate.uses,
          );
          assert.ok(match, `${path}: ${candidate.uses}`);
          const action = match[1] ?? "";
          pins.set(action, (pins.get(action) ?? new Set()).add(match[2] ?? ""));
        }
      }
    }
    for (const [action, commits] of pins) {
      assert.equal(commits.size, 1, `${action}: ${[...commits].join(", ")}`);
    }
    assert.ok(pins.has("actions/checkout"));
  });

  it("lets no job or step be skipped or let fail, except where it must", () => {
    const found: string[] = [];
    for (const { path, workflow } of files) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        const parts: [string, Record<string, unknown>][] = [
          [name, job as unknown as Record<string, unknown>],
          ...job.steps.map(
            (candidate, index): [string, Record<string, unknown>] => [
              `${name} step ${index}`,
              candidate as unknown as Record<string, unknown>,
            ],
          ),
        ];
        for (const [where, part] of parts) {
          for (const key of ["if", "continue-on-error"]) {
            if (key in part)
              found.push(`${path} ${where} ${key}: ${String(part[key])}`);
          }
        }
      }
    }
    assert.deepEqual(found.sort(), [
      ".github/workflows/check.yml check if: always()",
      ".github/workflows/check.yml layout if: github.event_name != 'pull_request'",
      ".github/workflows/winch.yml close if: needs.route.outputs.kind == 'close'",
      `.github/workflows/winch.yml continue if: ${CONTINUE_IF}`,
      ".github/workflows/winch.yml hand-back if: ${{ !cancelled() && needs.review.outputs.runs-asked != '' }}",
      `.github/workflows/winch.yml publish if: ${PUBLISH_IF}`,
      ".github/workflows/winch.yml publish step 4 if: needs.review.result == 'success'",
      ".github/workflows/winch.yml reproduce if: needs.review.outputs.runs-asked != ''",
      `.github/workflows/winch.yml resume if: ${RESUME_IF}`,
      `.github/workflows/winch.yml resume-failed if: ${RESUME_FAILED_IF}`,
      ".github/workflows/winch.yml review if: needs.run.outputs.exit == '4'",
      `.github/workflows/winch.yml route if: github.event_name == 'repository_dispatch' || (github.event_name == 'issues' && github.event.label.name == 'winch:run') || (github.event_name == 'issue_comment' && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) && !github.event.issue.pull_request && startsWith(github.event.comment.body, '/winch answer')) || (github.event_name == 'issue_comment' && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) && github.event.issue.pull_request && startsWith(github.event.comment.body, '/winch fix')) || (github.event_name == 'pull_request_target' && startsWith(github.event.pull_request.head.ref, 'winch/') && github.event.pull_request.head.repo.full_name == github.repository)`,
      ".github/workflows/winch.yml run if: needs.route.outputs.kind == 'run'",
      "templates/winch.yml close if: needs.route.outputs.kind == 'close'",
      `templates/winch.yml continue if: ${CONTINUE_IF}`,
      "templates/winch.yml hand-back if: ${{ !cancelled() && needs.review.outputs.runs-asked != '' }}",
      `templates/winch.yml publish if: ${PUBLISH_IF}`,
      "templates/winch.yml publish step 4 if: needs.review.result == 'success'",
      "templates/winch.yml reproduce if: needs.review.outputs.runs-asked != ''",
      `templates/winch.yml resume if: ${RESUME_IF}`,
      `templates/winch.yml resume-failed if: ${RESUME_FAILED_IF}`,
      "templates/winch.yml review if: needs.run.outputs.exit == '4'",
      `templates/winch.yml route if: github.event_name == 'repository_dispatch' || (github.event_name == 'issues' && github.event.label.name == 'winch:run') || (github.event_name == 'issue_comment' && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) && !github.event.issue.pull_request && startsWith(github.event.comment.body, '/winch answer')) || (github.event_name == 'issue_comment' && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) && github.event.issue.pull_request && startsWith(github.event.comment.body, '/winch fix')) || (github.event_name == 'pull_request_target' && startsWith(github.event.pull_request.head.ref, 'winch/') && github.event.pull_request.head.repo.full_name == github.repository)`,
      "templates/winch.yml run if: needs.route.outputs.kind == 'run'",
    ]);
  });

  it("installs the template here byte for byte", () => {
    assert.equal(text(".github/workflows/winch.yml"), text(TEMPLATE));
  });

  it("puts no expression into a run block", () => {
    for (const { path, workflow } of files) {
      for (const job of Object.values(workflow.jobs)) {
        for (const candidate of job.steps) {
          if (candidate.run === undefined) continue;
          assert.ok(
            !candidate.run.includes("${{"),
            `${path}: ${candidate.name ?? candidate.run}`,
          );
        }
      }
    }
  });
});

describe("release.yml", () => {
  const workflow = load(RELEASE);
  const build = workflow.jobs.build as Job;
  const publish = workflow.jobs.publish as Job;
  const refusal = "Refuse unless the inputs name the head of main";
  const head = "1".repeat(40);
  const other = "2".repeat(40);
  const inputs = {
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: head,
    VERSION: "1.2.3",
    COMMIT: head,
    REPO: "acme/widgets",
    GH_TOKEN: "test-token-not-real",
  };

  it("takes the commit and the version as inputs and starts only by hand, one run at a time", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
    const declared = (
      workflow.on.workflow_dispatch as {
        inputs: Record<string, Record<string, unknown>>;
      }
    ).inputs;
    assert.deepEqual(Object.keys(declared).sort(), ["commit", "version"]);
    for (const input of Object.values(declared)) {
      assert.equal(input.required, true);
      assert.equal(input.type, "string");
    }
    assert.deepEqual(workflow.env, {
      VERSION: expression("inputs.version"),
      COMMIT: expression("inputs.commit"),
      REPO: expression("github.repository"),
    });
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(workflow.concurrency, { group: "release" });
  });

  it("refuses before anything is checked out, then builds the named commit", () => {
    assert.deepEqual(
      build.steps.map(
        (candidate) => candidate.name ?? candidate.uses?.split("@")[0],
      ),
      [
        refusal,
        "actions/checkout",
        "Refuse unless the checkout is the commit",
        "actions/setup-node",
        "Refuse unless version matches package.json at the commit",
        "Install dependencies",
        "Check",
        "Pack and smoke-test the tarball",
        "actions/upload-artifact",
      ],
    );
    const checkout = build.steps[1] as Step;
    assert.deepEqual(checkout.with, {
      ref: expression("inputs.commit"),
      "persist-credentials": false,
    });
    assert.equal(runOf(build, "Install dependencies").trim(), "npm ci");
    assert.deepEqual(build.permissions, { contents: "read" });
    assert.deepEqual(
      build.steps.map((candidate) => candidate.env ?? null),
      [{ GH_TOKEN: expression("github.token") }, ...Array(8).fill(null)],
    );
    assert.equal(build.env, undefined);
  });

  it("publishes from the environment release, after the same refusal, at the named commit", () => {
    assert.deepEqual(Object.keys(workflow.jobs), ["build", "publish"]);
    assert.equal(publish.needs, "build");
    assert.equal(publish.environment, "release");
    assert.deepEqual(publish.permissions, { contents: "write" });
    assert.deepEqual(publish.env, { GH_TOKEN: expression("github.token") });
    assert.deepEqual(
      publish.steps.map(
        (candidate) => candidate.name ?? candidate.uses?.split("@")[0],
      ),
      [
        refusal,
        "Refuse if the tag already exists",
        "actions/download-artifact",
        "Write the release notes",
        "Create tag and GitHub Release",
      ],
    );
    assert.deepEqual(
      publish.steps.map((candidate) => candidate.env ?? null),
      [null, null, null, null, null],
    );
    assert.equal(runOf(publish, refusal), runOf(build, refusal));
    assert.match(
      runOf(publish, "Create tag and GitHub Release"),
      /--target "\$COMMIT"/,
    );
  });

  it("pins the with: map of every step and the text of every block no test runs", () => {
    assertPins(build, [
      [refusal, null, RUNS],
      [
        "actions/checkout",
        { ref: expression("inputs.commit"), "persist-credentials": false },
        null,
      ],
      ["Refuse unless the checkout is the commit", null, RUNS],
      [
        "actions/setup-node",
        { "node-version": 24, "package-manager-cache": false },
        null,
      ],
      ["Refuse unless version matches package.json at the commit", null, RUNS],
      ["Install dependencies", null, "npm ci"],
      ["Check", null, "npm run check"],
      [
        "Pack and smoke-test the tarball",
        null,
        [
          "set -euo pipefail",
          "npm pack",
          'tarball="winch-cli-$VERSION.tgz"',
          'printed=$(npx --yes "./$tarball" --version)',
          'if [[ "$printed" != "$VERSION" ]]; then',
          `  echo "::error::$tarball --version printed '$printed', expected '$VERSION'"`,
          "  exit 1",
          "fi",
        ].join("\n"),
      ],
      [
        "actions/upload-artifact",
        {
          name: "tarball",
          path: `winch-cli-${expression("inputs.version")}.tgz`,
          "if-no-files-found": "error",
          "retention-days": 7,
        },
        null,
      ],
    ]);
    assertPins(publish, [
      [refusal, null, RUNS],
      ["Refuse if the tag already exists", null, RUNS],
      ["actions/download-artifact", { name: "tarball" }, null],
      ["Write the release notes", null, RUNS],
      [
        "Create tag and GitHub Release",
        null,
        [
          "set -euo pipefail",
          "prerelease=()",
          'if [[ "$VERSION" == *-* ]]; then prerelease=(--prerelease); fi',
          "notes=(--generate-notes)",
          "if [[ -f notes.md ]]; then notes=(--notes-file notes.md); fi",
          'gh release create "v$VERSION" "winch-cli-$VERSION.tgz" \\',
          '  --repo "$REPO" \\',
          '  --target "$COMMIT" \\',
          '  --title "v$VERSION" \\',
          `  "\${notes[@]}" \\`,
          `  "\${prerelease[@]}"`,
        ].join("\n"),
      ],
    ]);
  });

  it("accepts the head of main that the run was started at, asked for at GitHub", () => {
    for (const job of [build, publish]) {
      const run = shell(runOf(job, refusal), inputs, { gh: { out: head } });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.match(run.stdout, /is the head of main/);
      assert.equal(
        run.calls,
        "api repos/acme/widgets/git/ref/heads/main --jq .object.sha\n",
      );
    }
  });

  for (const version of ["0.0.1", "0.0.1-rc.2", "10.20.30-beta.1"]) {
    it(`accepts the version ${version}`, () => {
      const run = shell(
        runOf(build, refusal),
        { ...inputs, VERSION: version },
        { gh: { out: head } },
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
    });
  }

  for (const version of [
    "",
    "1.2",
    "v1.2.3",
    "01.2.3",
    "1.2.3 ",
    "1.2.3\n::warning::MARKER",
    "1.2.3-::warning::MARKER",
  ]) {
    it(`refuses the version ${JSON.stringify(version)} without printing it or asking GitHub`, () => {
      for (const job of [build, publish]) {
        const run = shell(
          runOf(job, refusal),
          { ...inputs, VERSION: version },
          { gh: { out: head } },
        );
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.equal(
          run.stdout,
          "::error::version must be a version number such as 1.2.3 or 1.2.3-rc.1\n",
        );
        assert.doesNotMatch(run.stderr, /MARKER/);
        assert.equal(run.calls, "");
      }
    });
  }

  for (const [what, commit] of [
    ["a branch name", "main"],
    ["a tag", "v0.0.1-rc.1"],
    ["a short hash", head.slice(0, 7)],
    ["a hash in upper case", "A".repeat(40)],
    ["a hash with a line after it", `${head}\nx`],
    ["a hash with a space", ` ${head}`],
    ["nothing", ""],
  ] as const) {
    it(`refuses ${what} without asking GitHub`, () => {
      for (const job of [build, publish]) {
        const run = shell(
          runOf(job, refusal),
          { ...inputs, COMMIT: commit },
          { gh: { out: head } },
        );
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.equal(
          run.stdout,
          "::error::commit must be a full commit hash: 40 lower-case hex digits\n",
        );
        assert.equal(run.calls, "");
      }
    });
  }

  it("refuses a commit that is not the one the run was started at, without asking GitHub", () => {
    for (const job of [build, publish]) {
      const run = shell(
        runOf(job, refusal),
        { ...inputs, GITHUB_SHA: other },
        { gh: { out: head } },
      );
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(
        run.stdout,
        `::error::commit ${head} is not the commit this run was started at, ${other}\n`,
      );
      assert.equal(run.calls, "");
    }
  });

  it("refuses a commit that is not the head of main any more", () => {
    for (const job of [build, publish]) {
      const run = shell(
        runOf(job, refusal),
        { ...inputs, GITHUB_SHA: other, COMMIT: other },
        { gh: { out: head } },
      );
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(
        run.stdout,
        `::error::commit ${other} is not the head of main, which is ${head}\n`,
      );
    }
  });

  it("refuses when GitHub cannot say what the head of main is", () => {
    for (const job of [build, publish]) {
      const run = shell(runOf(job, refusal), inputs, {
        gh: { err: "HTTP 502: Bad Gateway", exit: 1 },
      });
      assert.notEqual(run.status, 0);
      assert.doesNotMatch(run.stdout, /is the head of main/);
    }
  });

  it("refuses a run started from another branch", () => {
    for (const job of [build, publish]) {
      const run = shell(
        runOf(job, refusal),
        { ...inputs, GITHUB_REF: "refs/heads/feature" },
        { gh: { out: head } },
      );
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(
        run.stdout,
        "::error::release.yml releases only when it is started from main\n",
      );
      assert.equal(run.calls, "");
    }
  });

  it("refuses a checkout that is not the commit", () => {
    const { dir, sha } = repository();
    const script = runOf(build, "Refuse unless the checkout is the commit");
    const same = shell(script, { COMMIT: sha, ...gitEnv(dir) }, { cwd: dir });
    assert.equal(same.status, 0, same.stdout + same.stderr);
    const moved = shell(
      script,
      { COMMIT: other, ...gitEnv(dir) },
      { cwd: dir },
    );
    assert.equal(moved.status, 1, moved.stdout + moved.stderr);
    assert.equal(
      moved.stdout,
      `::error::the checkout is ${sha}, not ${other}\n`,
    );
  });

  it("refuses a version other than the one in package.json at the commit", () => {
    const dir = freshDir();
    writeFileSync(join(dir, "package.json"), '{ "version": "1.2.3" }\n');
    const script = runOf(
      build,
      "Refuse unless version matches package.json at the commit",
    );
    const same = shell(
      script,
      { VERSION: "1.2.3", COMMIT: head },
      { cwd: dir },
    );
    assert.equal(same.status, 0, same.stdout + same.stderr);
    const differs = shell(
      script,
      { VERSION: "1.2.4", COMMIT: head },
      { cwd: dir },
    );
    assert.equal(differs.status, 1, differs.stdout + differs.stderr);
    assert.equal(
      differs.stdout,
      `::error::version '1.2.4' does not equal package.json version '1.2.3' at ${head}\n`,
    );
  });

  describe("the tag refusal", () => {
    const script = runOf(publish, "Refuse if the tag already exists");
    const env = {
      VERSION: "1.2.3",
      REPO: "acme/widgets",
      GH_TOKEN: "test-token-not-real",
    };

    it("refuses a tag that exists", () => {
      const run = shell(script, env, {
        gh: { out: '{"ref":"refs/tags/v1.2.3"}' },
      });
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(run.stdout, "::error::tag v1.2.3 already exists\n");
      assert.equal(run.calls, "api repos/acme/widgets/git/ref/tags/v1.2.3\n");
    });

    it("goes on when GitHub answers 404", () => {
      const run = shell(script, env, {
        gh: { err: "gh: Not Found (HTTP 404)", exit: 1 },
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(run.stdout, "");
    });

    for (const [answer, status] of [
      ["HTTP 502: Bad Gateway\n::warning::MARKER", "502"],
      ["connection refused ::warning::MARKER", "unknown"],
    ] as const) {
      it(`refuses any other answer and prints only its status (${status})`, () => {
        const run = shell(script, env, { gh: { err: answer, exit: 1 } });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.equal(
          run.stdout,
          `::error::could not check whether tag v1.2.3 exists: HTTP status ${status}\n`,
        );
        assert.doesNotMatch(run.stderr, /MARKER/);
      });
    }
  });

  describe("the release notes", () => {
    const script = runOf(publish, "Write the release notes");
    const env = {
      VERSION: "1.2.3",
      COMMIT: head,
      REPO: "acme/widgets",
      GH_TOKEN: "test-token-not-real",
    };
    const notes = (gh: GhAnswer) => {
      const cwd = freshDir();
      const run = shell(script, env, { cwd, gh });
      const file = join(cwd, "notes.md");
      return {
        run,
        notes: existsSync(file) ? readFileSync(file, "utf8") : null,
      };
    };
    const section = (version: string, ...after: string[]) =>
      [
        "# Changelog",
        "",
        "## [1.2.4]",
        "",
        "- later",
        "",
        version,
        "",
        "- this one ::warning::MARKER",
        "",
        "",
        ...after,
      ].join("\n");
    const generated =
      "release notes: generated by GitHub, since CHANGELOG.md has no section 1.2.3 with text\n";

    for (const [name, changelog, expected] of [
      [
        "the heading with a date, before an older section",
        section("## [1.2.3] - 2026-12-18", "## [1.2.3-rc.1]", "", "- earlier"),
        "\n- this one ::warning::MARKER\n",
      ],
      [
        "the version as the last section, with link definitions after it",
        section(
          "## [1.2.3]",
          "[1.2.4]: https://example.invalid/compare/v1.2.3...v1.2.4",
          "[1.2.3]: https://example.invalid/releases/v1.2.3",
        ),
        "\n- this one ::warning::MARKER\n",
      ],
      [
        "an HTML comment after it",
        section("## [1.2.3]", "<!-- links -->", "- not notes"),
        "\n- this one ::warning::MARKER\n",
      ],
      [
        "a `## ` and a link definition inside a code fence",
        section(
          "## [1.2.3]",
          "```md",
          "## not a heading",
          "[x]: not a definition",
          "```",
          "",
          "## [1.2.2]",
          "- older",
        ),
        "\n- this one ::warning::MARKER\n\n\n```md\n## not a heading\n[x]: not a definition\n```\n",
      ],
    ] as const) {
      it(`takes the version's section of CHANGELOG.md at the commit and prints none of it: ${name}`, () => {
        const { run, notes: written } = notes({ out: changelog });
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(written, expected);
        assert.equal(
          run.stdout,
          "release notes: the section 1.2.3 of CHANGELOG.md\n",
        );
        assert.equal(
          run.calls,
          `api -H Accept: application/vnd.github.raw repos/acme/widgets/contents/CHANGELOG.md?ref=${head}\n`,
        );
      });
    }

    it("matches `## [0.2.0] - 2026-12-19` for 0.2.0 and no other heading of that version", () => {
      const cwd = freshDir();
      const run = shell(
        script,
        { ...env, VERSION: "0.2.0" },
        {
          cwd,
          gh: {
            out: [
              "## [0.2.0-rc.1]",
              "- candidate",
              "## [0.2.0]x",
              "- glued",
              "## [0.2.0] - 2026-12-19",
              "- released",
            ].join("\n"),
          },
        },
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(readFileSync(join(cwd, "notes.md"), "utf8"), "- released\n");
    });

    it("removes a notes.md left in the directory before it reads anything", () => {
      const cwd = freshDir();
      writeFileSync(join(cwd, "notes.md"), "stale\n");
      const run = shell(script, env, {
        cwd,
        gh: { err: "gh: Not Found (HTTP 404)", exit: 1 },
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(existsSync(join(cwd, "notes.md")), false);
    });

    for (const [name, gh] of [
      [
        "no CHANGELOG.md (HTTP 404)",
        { err: "gh: Not Found (HTTP 404)", exit: 1 },
      ],
      [
        "no section for the version",
        {
          out: "# Changelog\n\n## [1.2.4]\n\n- later\n\n## [1.2.30]\n\n- other",
        },
      ],
      [
        "an empty section",
        {
          out: "## [1.2.3]\n\n  \n\n[1.2.3]: https://example.invalid\n## [1.2.2]\n\n- older",
        },
      ],
    ] as const) {
      it(`leaves the notes to GitHub with ${name}`, () => {
        const { run, notes: written } = notes(gh);
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(written, null);
        assert.equal(run.stdout, generated);
        assert.doesNotMatch(run.stdout + run.stderr, /Not Found/);
      });
    }

    it("stops the release when CHANGELOG.md cannot be read for another reason (HTTP 500)", () => {
      const { run, notes: written } = notes({
        err: "gh: Server Error ::warning::MARKER (HTTP 500)",
        exit: 1,
      });
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(written, null);
      assert.equal(
        run.stdout,
        `::error::could not read CHANGELOG.md at ${head}: HTTP status 500\n`,
      );
      assert.doesNotMatch(run.stdout + run.stderr, /MARKER/);
    });
  });
});

describe("check.yml", () => {
  const workflow = load(CHECK);
  const jobs = workflow.jobs;
  const check = jobs.check as Job;
  const gate = "Require every job to succeed";

  it("starts on a pull request, on a push to main and by hand", () => {
    assert.deepEqual(workflow.on, {
      pull_request: null,
      push: { branches: ["main"] },
      workflow_dispatch: null,
    });
  });

  it("runs the suite on Linux with Node 24 on a pull request, else with Node 22 and 24 and in two layouts", () => {
    assert.deepEqual(Object.keys(jobs), ["node", "layout", "check"]);
    const node = jobs.node as Job;
    assert.equal(node["runs-on"], "ubuntu-latest");
    const matrix = node.strategy?.matrix ?? {};
    assert.deepEqual(Object.keys(matrix), ["node"]);
    const [, event, then = "", otherwise = ""] =
      /^\$\{\{ fromJSON\(github\.event_name == '(\w+)' && '([^']+)' \|\| '([^']+)'\) \}\}$/.exec(
        String(matrix.node),
      ) ?? assert.fail(String(matrix.node));
    assert.equal(event, "pull_request");
    assert.deepEqual(JSON.parse(then), [24]);
    assert.deepEqual(JSON.parse(otherwise), [22, 24]);
    const layout = jobs.layout as Job;
    assert.equal(layout.if, "github.event_name != 'pull_request'");
    assert.deepEqual(layout.strategy?.matrix, {
      layout: ["tmpdir-link", "protocol-never"],
    });
    assert.equal(layout.strategy?.["fail-fast"], false);
    for (const name of ["node", "layout"]) {
      const job = jobs[name] as Job;
      const install = indexOfRun(job, "npm ci");
      const suite = indexOfRun(job, "npm run check");
      assert.ok(install > 0 && suite > install, name);
      for (const part of [job, ...job.steps]) {
        assert.ok(
          !("continue-on-error" in part),
          `${name}: ${JSON.stringify(part)}`,
        );
      }
    }
    assert.ok(
      layout.steps.findIndex(
        (candidate) => candidate.name === "Set up the layout",
      ) < indexOfRun(layout, "npm ci"),
    );
  });

  it("makes check stand for every other job, always", () => {
    assert.equal(check.name, "check");
    assert.equal(check.if, "always()");
    const others = Object.keys(jobs).filter((name) => name !== "check");
    assert.deepEqual(check.needs, others);
    assert.equal(check.steps.length, 1);
    const { EVENT, ...env } = step(check, gate).env ?? {};
    assert.equal(EVENT, expression("github.event_name"));
    assert.deepEqual(
      Object.keys(env).sort(),
      others.map((name) => name.toUpperCase()).sort(),
    );
    for (const name of others) {
      assert.equal(env[name.toUpperCase()], expression(`needs.${name}.result`));
    }
  });

  it("pins the environment of every step, the layout to the matrix", () => {
    assert.equal(workflow.env, undefined);
    const steps = (name: string) =>
      (jobs[name] as Job).steps.map((candidate) => candidate.env ?? null);
    assert.deepEqual(steps("node"), [null, null, null, null, null]);
    assert.deepEqual(steps("layout"), [
      null,
      null,
      { LAYOUT: expression("matrix.layout") },
      null,
      null,
      null,
      null,
    ]);
    for (const name of Object.keys(jobs)) {
      assert.equal((jobs[name] as Job).env, undefined, name);
    }
  });

  it("pins the with: map of every step and the text of every block no test runs", () => {
    const checkout: Pin = [
      "actions/checkout",
      { "persist-credentials": false },
      null,
    ];
    const suite: Pin[] = [
      ["run", null, "npm ci"],
      ["run", null, "npm run check"],
      ["run", null, "node src/cli.ts --version"],
    ];
    assertPins(jobs.node as Job, [
      checkout,
      [
        "actions/setup-node",
        { "node-version": expression("matrix.node"), cache: "npm" },
        null,
      ],
      ...suite,
    ]);
    assertPins(jobs.layout as Job, [
      checkout,
      ["actions/setup-node", { "node-version": 24, cache: "npm" }, null],
      ["Set up the layout", null, RUNS],
      ["Show the layout", null, showLayout],
      ...suite,
    ]);
    assertPins(check, [[gate, null, RUNS]]);
  });

  it("passes check only when every job succeeded, or layout was skipped on a pull request", () => {
    const script = runOf(check, gate);
    const results = [
      "success",
      "failure",
      "cancelled",
      "skipped",
      "",
      "unknown",
    ];
    const passed: string[] = [];
    for (const EVENT of ["pull_request", "push", "workflow_dispatch"]) {
      for (const NODE of results) {
        for (const LAYOUT of results) {
          const run = bash(script, { EVENT, NODE, LAYOUT });
          const row = `${EVENT}: node ${NODE}, layout ${LAYOUT}`;
          assert.ok(run.status === 0 || run.status === 1, row + run.stderr);
          if (run.status === 0) passed.push(row);
        }
      }
    }
    assert.deepEqual(passed, [
      "pull_request: node success, layout success",
      "pull_request: node success, layout skipped",
      "push: node success, layout success",
      "workflow_dispatch: node success, layout success",
    ]);
  });

  describe("the layouts", () => {
    const script = runOf(jobs.layout as Job, "Set up the layout");

    function setUp(layout: string) {
      const dir = freshDir();
      const env = join(dir, "github-env");
      const run = bash(script, {
        LAYOUT: layout,
        RUNNER_TEMP: dir,
        GITHUB_ENV: env,
      });
      return {
        run,
        dir,
        lines: existsSync(env)
          ? readFileSync(env, "utf8").split("\n").filter(Boolean)
          : [],
      };
    }

    it("names a symbolic link to a directory as TMPDIR", () => {
      const { run, dir, lines } = setUp("tmpdir-link");
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const link = join(dir, "tmp-link");
      assert.deepEqual(lines, [`TMPDIR=${link}`]);
      assert.ok(lstatSync(link).isSymbolicLink());
      assert.ok(statSync(link).isDirectory());
      assert.notEqual(realpathSync(link), link);
    });

    it("names a global git configuration that allows no protocol", () => {
      const { run, dir, lines } = setUp("protocol-never");
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const file = join(dir, "gitconfig-protocol-never");
      assert.deepEqual(lines, [`GIT_CONFIG_GLOBAL=${file}`]);
      const read = spawnSync(
        "git",
        ["config", "--global", "--get", "protocol.allow"],
        {
          env: {
            PATH: process.env.PATH ?? "",
            GIT_CONFIG_GLOBAL: file,
            GIT_CONFIG_NOSYSTEM: "1",
          },
          encoding: "utf8",
        },
      );
      assert.equal(read.status, 0, read.stderr);
      assert.equal(read.stdout, "never\n");
    });

    it("fails for a layout it does not know", () => {
      const { run, lines } = setUp("tmpdir");
      assert.equal(run.status, 1);
      assert.deepEqual(lines, []);
    });
  });
});

describe("check-macos.yml", () => {
  const workflow = load(CHECK_MACOS);
  const macos = workflow.jobs.macos as Job;

  it("runs the suite on macOS with Node 26, only when started by hand", () => {
    assert.deepEqual(workflow.on, { workflow_dispatch: null });
    assert.deepEqual(Object.keys(workflow.jobs), ["macos"]);
    assert.match(macos["runs-on"] ?? "", /^macos-/);
    assert.equal(workflow.env, undefined);
    assert.equal(macos.env, undefined);
    assert.deepEqual(
      macos.steps.map((candidate) => candidate.env ?? null),
      [null, null, null, null, null, null],
    );
    for (const part of [macos, ...macos.steps]) {
      assert.ok(!("continue-on-error" in part), JSON.stringify(part));
    }
    assert.ok(indexOfRun(macos, "npm run check") > indexOfRun(macos, "npm ci"));
  });

  it("pins the with: map of every step and the text of every block no test runs", () => {
    assertPins(macos, [
      ["actions/checkout", { "persist-credentials": false }, null],
      ["actions/setup-node", { "node-version": 26, cache: "npm" }, null],
      ["Show the layout", null, showLayout],
      ["run", null, "npm ci"],
      ["run", null, "npm run check"],
      ["run", null, "node src/cli.ts --version"],
    ]);
  });
});

describe("templates/winch.yml", () => {
  const source = text(TEMPLATE);
  const workflow = load(TEMPLATE);
  const jobs = workflow.jobs;
  const job = jobs.run as Job;
  const route = jobs.route as Job;
  const item = "Item reference";
  const engineKey = expression("secrets.ANTHROPIC_API_KEY");
  const appToken = expression("steps.app.outputs.token");
  const itemOut = expression("needs.route.outputs.item");
  const order = [
    "route",
    "run",
    "resume",
    "resume-failed",
    "review",
    "reproduce",
    "hand-back",
    "publish",
    "continue",
    "close",
  ];
  const each = () =>
    order.map((name): [string, Job] => [name, jobs[name] as Job]);
  const appStep = (candidate: Job) =>
    candidate.steps.find((s) =>
      s.uses?.startsWith("actions/create-github-app-token@"),
    );
  const checkouts = (candidate: Job) =>
    candidate.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
  const json = (value: unknown) => JSON.stringify(value);

  it("starts on the run label, an answer, a fix, a dispatch and a closed pull request", () => {
    assert.deepEqual(workflow.on, {
      issues: { types: ["labeled"] },
      issue_comment: { types: ["created"] },
      repository_dispatch: { types: ["winch-run"] },
      pull_request_target: { types: ["closed"] },
    });
    assert.deepEqual(Object.keys(jobs), order);
    assert.equal(
      route.if,
      [
        "github.event_name == 'repository_dispatch' ||",
        "(github.event_name == 'issues' && github.event.label.name == 'winch:run') ||",
        // Comments start a run only from the owner, a member or a collaborator (the approver, round 1, ruling 3).
        "(github.event_name == 'issue_comment' && contains(fromJSON('[\"OWNER\",\"MEMBER\",\"COLLABORATOR\"]'), github.event.comment.author_association) && !github.event.issue.pull_request && startsWith(github.event.comment.body, '/winch answer')) ||",
        "(github.event_name == 'issue_comment' && contains(fromJSON('[\"OWNER\",\"MEMBER\",\"COLLABORATOR\"]'), github.event.comment.author_association) && github.event.issue.pull_request && startsWith(github.event.comment.body, '/winch fix')) ||",
        "(github.event_name == 'pull_request_target' && startsWith(github.event.pull_request.head.ref, 'winch/') && github.event.pull_request.head.repo.full_name == github.repository)",
      ].join(" "),
    );
  });

  it("chains the jobs: a run up to the review, a review, runs it asked for or the publishing, then the next start", () => {
    const needs = Object.fromEntries(
      each().map(([name, candidate]) => [name, candidate.needs ?? null]),
    );
    assert.deepEqual(needs, {
      route: null,
      run: "route",
      resume: ["route", "run", "review"],
      "resume-failed": ["route", "resume"],
      review: ["route", "run"],
      reproduce: ["route", "review"],
      "hand-back": ["route", "review", "reproduce"],
      publish: ["route", "run", "review"],
      continue: ["route", "publish"],
      close: "route",
    });
    const conditions = Object.fromEntries(
      each().map(([name, candidate]) => [name, candidate.if ?? null]),
    );
    assert.deepEqual(conditions, {
      route: route.if,
      run: "needs.route.outputs.kind == 'run'",
      // #94: exit 3 only when this start finished and pushed a station; a start that finished none exits 1.
      resume: RESUME_IF,
      "resume-failed": RESUME_FAILED_IF,
      review: "needs.run.outputs.exit == '4'",
      reproduce: "needs.review.outputs.runs-asked != ''",
      "hand-back":
        "${{ !cancelled() && needs.review.outputs.runs-asked != '' }}",
      // Exit 5 of run publishes again; a review publishes only with a review.md and no runs asked (#76).
      publish: PUBLISH_IF,
      continue: CONTINUE_IF,
      close: "needs.route.outputs.kind == 'close'",
    });
    for (const [name, candidate] of each()) {
      for (const part of candidate.steps) {
        // The one step that only a review job's run has something for: its artifact.
        if (
          name === "publish" &&
          part.uses?.startsWith("actions/download-artifact@")
        ) {
          assert.equal(part.if, "needs.review.result == 'success'");
          continue;
        }
        assert.ok(!("if" in part), `${name}: ${json(part)}`);
        assert.ok(!("continue-on-error" in part), `${name}: ${json(part)}`);
      }
    }
  });

  it("gives the workflow no permission and each job only what it reads", () => {
    assert.deepEqual(workflow.permissions, {});
    assert.equal(workflow.env, undefined);
    const permissions = Object.fromEntries(
      each().map(([name, candidate]) => [name, candidate.permissions ?? null]),
    );
    assert.deepEqual(permissions, {
      route: { contents: "read", "pull-requests": "read" },
      run: { contents: "read" },
      resume: null,
      "resume-failed": { issues: "write" },
      review: null,
      reproduce: { contents: "read" },
      "hand-back": null,
      publish: null,
      continue: null,
      close: null,
    });
  });

  it("keeps the reviewer's token in publish alone, behind the environment reviewer", () => {
    for (const [name, candidate] of each()) {
      const body = json(candidate);
      if (name === "publish") {
        assert.equal(candidate.environment, "reviewer");
        assert.deepEqual(appStep(candidate)?.with, {
          "client-id": expression("vars.REVIEWER_APP_CLIENT_ID"),
          "private-key": expression("secrets.REVIEWER_APP_PRIVATE_KEY"),
          "permission-contents": "read",
          "permission-pull-requests": "write",
        });
        assert.doesNotMatch(body, /AUTHOR_APP|ANTHROPIC/);
      } else {
        assert.equal(candidate.environment, undefined, name);
        assert.doesNotMatch(body, /REVIEWER_APP/, name);
      }
    }
  });

  it("gives the engine key to run and review alone, and there only to the steps that run winch", () => {
    for (const [name, candidate] of each()) {
      for (const part of candidate.steps) {
        const key = part.env?.ANTHROPIC_API_KEY;
        const winch = /^node \.winch\/bin\/winch\.mjs (check|run )/m.test(
          part.run ?? "",
        );
        if ((name === "run" || name === "review") && winch) {
          assert.equal(key, engineKey, `${name}: ${part.name}`);
        } else {
          assert.equal(key, undefined, `${name}: ${part.name}`);
        }
      }
      assert.equal(candidate.env, undefined, name);
    }
    assert.equal(source.match(/secrets\.ANTHROPIC_API_KEY/g)?.length, 3);
    // One engine key on CI (the approver, 15 December): no other provider's secret.
    assert.doesNotMatch(
      source,
      /OPENROUTER|OPENAI|secrets\.(?!ANTHROPIC_API_KEY|AUTHOR_APP_PRIVATE_KEY|REVIEWER_APP_PRIVATE_KEY)/,
    );
  });

  it("gives the author token to the jobs that write, never to route, reproduce or publish", () => {
    const author = {
      "client-id": expression("vars.AUTHOR_APP_CLIENT_ID"),
      "private-key": expression("secrets.AUTHOR_APP_PRIVATE_KEY"),
    };
    const write = {
      ...author,
      "permission-contents": "write",
      "permission-pull-requests": "write",
      "permission-issues": "write",
    };
    const checks = {
      "permission-checks": "read",
      "permission-statuses": "read",
    };
    const dispatch = { ...author, "permission-contents": "write" };
    const asked = Object.fromEntries(
      each().map(([name, candidate]) => [
        name,
        appStep(candidate)?.with ?? null,
      ]),
    );
    assert.deepEqual(asked, {
      route: null,
      run: { ...write, ...checks, "permission-actions": "read" },
      resume: dispatch,
      "resume-failed": null,
      review: { ...write, ...checks, "permission-actions": "read" },
      reproduce: null,
      // Commits and pushes run-result.md, then dispatches: contents alone (round 1, finding 6).
      "hand-back": dispatch,
      publish: asked.publish,
      continue: dispatch,
      close: { ...write, ...checks, "permission-actions": "read" },
    });
  });

  it("runs the requested commands without a secret, a write token or a kept credential, as the last step", () => {
    const reproduce = jobs.reproduce as Job;
    const body = json(reproduce);
    assert.doesNotMatch(
      body,
      /secrets\.|github\.token|"token"|GITHUB_TOKEN|GH_TOKEN/,
    );
    assert.equal(appStep(reproduce), undefined);
    for (const checkout of checkouts(reproduce)) {
      assert.equal(checkout.with?.["persist-credentials"], false);
    }
    assert.deepEqual(
      checkouts(reproduce).map((c) => [c.with?.ref, c.with?.path]),
      [
        [expression("needs.review.outputs.runs-asked"), "head"],
        [expression("github.event.repository.default_branch"), "program"],
      ],
    );
    const last = reproduce.steps.at(-1) as Step;
    assert.equal(last.name, "Requested runs");
    assert.match(
      last.run ?? "",
      /^"\$\{quiet\[@\]\}" node \.\.\/program\/\.winch\/bin\/winch\.mjs reproduce "\$ITEM" "\$RUNNER_TEMP\/run-result\.md"$/m,
    );
    assert.match(
      last.run ?? "",
      /^quiet=\(env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STATE -u GITHUB_STEP_SUMMARY -u BASH_ENV\)$/m,
    );
    assert.equal(
      reproduce.steps.filter((s) => s.run !== undefined).length,
      1,
      "the install and the runs are one step, the last",
    );
  });

  it("mints the token of run after both installs, and checks out read-only before them", () => {
    const at = (name: string) =>
      job.steps.findIndex(
        (s) => s.name === name || s.uses?.split("@")[0] === name,
      );
    const [first, second] = checkouts(job);
    assert.deepEqual(first?.with, {
      "fetch-depth": 0,
      "persist-credentials": false,
    });
    assert.deepEqual(second?.with, {
      token: appToken,
      "fetch-depth": 0,
      clean: false,
    });
    assert.ok(at("Tools") < at("actions/create-github-app-token"));
    assert.ok(
      at("Install dependencies") < at("actions/create-github-app-token"),
    );
    assert.ok(at("Token end") < at("actions/create-github-app-token"));
    assert.ok(job.steps.indexOf(first as Step) < at("Install dependencies"));
    assert.ok(
      job.steps.indexOf(second as Step) > at("actions/create-github-app-token"),
    );
    assert.match(runOf(job, "Tools"), /^claude --version$/m);
  });

  it("checks out every job that calls winch with its whole history", () => {
    for (const name of ["run", "review", "hand-back", "publish", "close"]) {
      for (const checkout of checkouts(jobs[name] as Job)) {
        assert.equal(checkout.with?.["fetch-depth"], 0, name);
      }
    }
    for (const name of ["publish", "close"]) {
      const [checkout] = checkouts(jobs[name] as Job);
      assert.equal(
        checkout?.with?.ref,
        expression("github.event.repository.default_branch"),
        name,
      );
    }
  });

  it("checks out at the measured commit and writes no credential, in every job", () => {
    for (const [name, candidate] of each()) {
      for (const checkout of checkouts(candidate)) {
        assert.equal(checkout.uses, CHECKOUT, name);
      }
      for (const part of candidate.steps) {
        const run = part.run ?? "";
        assert.doesNotMatch(run, /extraheader|credential|insteadof|askpass/i);
        for (const call of run.matchAll(/git\s+config\s+(\S+)/g)) {
          assert.ok(
            ["user.name", "user.email"].includes(call[1] ?? ""),
            call[0],
          );
        }
      }
    }
  });

  it("keeps every job within the token's hour, and the writers of an item one at a time", () => {
    for (const [name, candidate] of each()) {
      const limit = candidate["timeout-minutes"];
      assert.equal(typeof limit, "number", name);
      assert.ok((limit as number) <= 60, name);
    }
    for (const name of ["run", "review", "hand-back", "close"]) {
      assert.deepEqual(
        (jobs[name] as Job).concurrency,
        { group: `winch-${itemOut}`, "cancel-in-progress": false },
        name,
      );
    }
  });

  /** A stand-in `gh` whose answer depends on its arguments: the first pattern found in them wins. */
  function routeRun(env: Record<string, string>, answers: [string, string][]) {
    const dir = freshDir();
    const output = join(dir, "github-output");
    const lines = [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${join(dir, "gh.log")}'`,
      'case "$*" in',
    ];
    for (const [pattern, out] of answers) {
      writeFileSync(join(dir, `${lines.length}.out`), `${out}\n`);
      lines.push(
        `  *'${pattern}'*) cat '${join(dir, `${lines.length}.out`)}' ;;`,
      );
    }
    lines.push("  *) exit 1 ;;", "esac", "");
    writeFileSync(join(dir, "gh"), lines.join("\n"));
    chmodSync(join(dir, "gh"), 0o755);
    const run = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-c", runOf(route, item)],
      {
        cwd: dir,
        env: {
          PATH: `${dir}:${process.env.PATH ?? ""}`,
          GITHUB_OUTPUT: output,
          REPO: "acme/widgets",
          GH_TOKEN: "test-token-not-real",
          EVENT: "",
          ISSUE: "",
          PULL_REQUEST: "",
          DISPATCHED: "",
          REPUBLISHED: "",
          HEAD_REF: "",
          COMMENT_ID: "",
          COMMENT_BODY: "",
          ...env,
        },
        encoding: "utf8",
      },
    );
    return {
      run,
      written: existsSync(output) ? readFileSync(output, "utf8") : "",
      calls: existsSync(join(dir, "gh.log"))
        ? readFileSync(join(dir, "gh.log"), "utf8")
        : "",
    };
  }

  it("hands the item on from every start, and only through the environment", () => {
    const [first] = route.steps;
    assert.equal(first?.name, item);
    assert.deepEqual(Object.keys(first?.env ?? {}).sort(), [
      "COMMENT_BODY",
      "COMMENT_ID",
      "DISPATCHED",
      "EVENT",
      "GH_TOKEN",
      "HEAD_REF",
      "ISSUE",
      "PULL_REQUEST",
      "REPO",
      "REPUBLISHED",
    ]);
    const fix = {
      EVENT: "issue_comment",
      ISSUE: "31",
      PULL_REQUEST: "https://x/31",
      COMMENT_ID: "4242",
    };
    const cases: [Record<string, string>, [string, string][], string][] = [
      [{ EVENT: "issues", ISSUE: "7" }, [], "item=7\nkind=run\n"],
      // The longest number main's template passed on.
      [
        { EVENT: "issues", ISSUE: "1234567890" },
        [],
        "item=1234567890\nkind=run\n",
      ],
      [
        { EVENT: "repository_dispatch", DISPATCHED: "7" },
        [],
        "item=7\nkind=run\n",
      ],
      [
        { EVENT: "pull_request_target", HEAD_REF: "winch/7-add-a-greeting" },
        [],
        "item=7\nkind=close\n",
      ],
      [
        {
          EVENT: "issue_comment",
          ISSUE: "31",
          PULL_REQUEST: "https://x/31",
          COMMENT_ID: "4242",
          COMMENT_BODY: "/winch fix F2 add a test for the empty list",
        },
        [["pulls/31", "acme/widgets winch/7-add-a-greeting"]],
        "fix-comment=4242\nitem=7\nkind=run\n",
      ],
      [
        { ...fix, COMMENT_BODY: "/winch fix F2 x" },
        [["pulls/31", "someone/widgets winch/7-add-a-greeting"]],
        "kind=none\n",
      ],
      [
        { ...fix, COMMENT_BODY: "/winch fix F2 x" },
        [["pulls/31", "acme/widgets feature/7-x"]],
        "kind=none\n",
      ],
      // Not a command for winch (#69, (a)), though the job's `if:` lets them through: no run, a green job.
      ...[
        "/winch fixing it",
        "/WINCH fix F2 x",
        "/winch fix\nF2 x",
        "/winch fix: F2 x",
        "/winch fix",
      ].map((body): [Record<string, string>, [string, string][], string] => [
        { ...fix, COMMENT_BODY: body },
        [["pulls/31", "acme/widgets winch/7-add-a-greeting"]],
        "kind=none\n",
      ]),
      [
        { ...fix, COMMENT_BODY: "/winch fix\u00a0F2 x" },
        [["pulls/31", "acme/widgets winch/7-add-a-greeting"]],
        "fix-comment=4242\nitem=7\nkind=run\n",
      ],
      [
        { EVENT: "issue_comment", ISSUE: "7" },
        [
          ["matching-refs", "refs/heads/winch/7-add-a-greeting"],
          ["execution-record.json", "open-question"],
        ],
        "item=7\nkind=run\n",
      ],
      [
        { EVENT: "issue_comment", ISSUE: "7" },
        [
          ["matching-refs", "refs/heads/winch/7-add-a-greeting"],
          ["execution-record.json", "human-check"],
        ],
        "item=7\nkind=none\n",
      ],
      [
        { EVENT: "issue_comment", ISSUE: "7" },
        [["matching-refs", ""]],
        "item=7\nkind=run\n",
      ],
    ];
    for (const [env, answers, expected] of cases) {
      const { run, written } = routeRun(env, answers);
      assert.equal(run.status, 0, json(env) + run.stdout + run.stderr);
      assert.equal(written, expected, json(env));
    }
  });

  it("looks up a stop for a person with these two calls, on an answer only", () => {
    const answer = routeRun({ EVENT: "issue_comment", ISSUE: "7" }, [
      ["matching-refs", "refs/heads/winch/7-add-a-greeting"],
      ["execution-record.json", "human-check"],
    ]);
    assert.equal(answer.run.status, 0, answer.run.stderr);
    assert.equal(
      answer.calls,
      [
        "api repos/acme/widgets/git/matching-refs/heads/winch/7- --jq .[].ref",
        'api repos/acme/widgets/contents/.winch/items/7-add-a-greeting/execution-record.json?ref=winch/7-add-a-greeting -H Accept: application/vnd.github.raw --jq .stopped.reason // ""',
        "",
      ].join("\n"),
    );
    const label = routeRun({ EVENT: "issues", ISSUE: "7" }, []);
    assert.equal(label.run.status, 0, label.run.stderr);
    assert.equal(label.calls, "");
  });

  for (const value of [
    "",
    "0",
    "07",
    "-7",
    "7 ",
    " 7",
    "12345678901",
    "7\nMARKER=1",
    "MARKER",
    "::warning::MARKER",
    "7$(echo MARKER)",
    "7;MARKER",
  ]) {
    it(`refuses the item ${JSON.stringify(value)} and prints nothing of it`, () => {
      const starts: Record<string, string>[] = [
        { EVENT: "issues", ISSUE: value },
        { EVENT: "repository_dispatch", DISPATCHED: value },
      ];
      for (const env of starts) {
        const { run, written } = routeRun(env, []);
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.equal(written, "");
        assert.equal(run.stdout, "::error::the item must be an issue number\n");
        assert.doesNotMatch(run.stderr, /MARKER/);
      }
    });
  }

  describe("the step that runs winch run", () => {
    const script = runOf(job, "winch run");

    function winchRun(exit: number, fixComment = "") {
      const dir = freshDir();
      const output = join(dir, "github-output");
      mkdirSync(join(dir, "bin"));
      writeFileSync(
        join(dir, "bin", "node"),
        `#!/bin/sh\nprintf '%s\\n' "$*" > '${join(dir, "args")}'\necho 'text\n::warning::x' >&2\nexit ${exit}\n`,
      );
      chmodSync(join(dir, "bin", "node"), 0o755);
      const run = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-e", "-c", script],
        {
          cwd: dir,
          env: {
            PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
            GITHUB_OUTPUT: output,
            ITEM: "7",
            FIX_COMMENT: fixComment,
          },
          encoding: "utf8",
        },
      );
      return {
        run,
        written: readFileSync(output, "utf8"),
        args: readFileSync(join(dir, "args"), "utf8"),
      };
    }

    it("names the comment of a /winch fix start, and none for any other start (#69)", () => {
      assert.equal(
        winchRun(4).args,
        ".winch/bin/winch.mjs run 7 --until review --wait-checks\n",
      );
      assert.equal(
        winchRun(4, "4242").args,
        ".winch/bin/winch.mjs run 7 --fix-comment 4242 --until review --wait-checks\n",
      );
    });

    for (const [exit, status] of [
      [0, 0],
      [1, 1],
      [3, 0],
      [4, 0],
      [5, 0],
    ] as const) {
      it(`hands exit ${exit} on to the jobs after it and ends the step with ${status}`, () => {
        const { run, written } = winchRun(exit);
        assert.equal(run.status, status, run.stdout + run.stderr);
        assert.equal(written, `exit=${exit}\n`);
      });
    }

    /**
     * The same step while required checks run: winch ends with the codes of `exits` one after another, the last one
     * again and again, and `date` and `sleep` stand for a clock that only `sleep` moves.
     */
    function waitingRun(
      exits: number[],
      { minutes = 60, label = 0, fixComment = "", end = "END" } = {},
    ) {
      const dir = freshDir();
      const bin = join(dir, "bin");
      const output = join(dir, "github-output");
      const log = join(dir, "calls");
      mkdirSync(bin);
      writeFileSync(join(dir, "clock"), "1000000\n");
      writeFileSync(join(dir, "exits"), `${exits.join("\n")}\n`);
      const stubs = {
        node: [
          `echo "winch $*" >> '${log}'`,
          `if [ -n "$GITHUB_STEP_SUMMARY" ]; then echo "$*" >> '${dir}/summaries'; fi`,
          `code=$(head -n 1 '${dir}/exits')`,
          `if [ "$(grep -c . '${dir}/exits')" -gt 1 ]; then tail -n +2 '${dir}/exits' > '${dir}/rest'; mv '${dir}/rest' '${dir}/exits'; fi`,
          'exit "$code"',
        ],
        sleep: [
          `echo "sleep $*" >> '${log}'`,
          `echo $(($(cat '${dir}/clock') + $1)) > '${dir}/clock.new'`,
          `mv '${dir}/clock.new' '${dir}/clock'`,
        ],
        date: [
          `if [ "$*" = "+%s" ]; then cat '${dir}/clock'; exit 0; fi`,
          `if [ "$*" = "-d END +%s" ]; then echo ${1000000 + minutes * 60}; exit 0; fi`,
          "exit 64",
        ],
        gh: [`echo "gh $*" >> '${log}'`, `exit ${label}`],
      };
      for (const [name, lines] of Object.entries(stubs)) {
        writeFileSync(join(bin, name), `#!/bin/sh\n${lines.join("\n")}\n`);
        chmodSync(join(bin, name), 0o755);
      }
      const run = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-e", "-c", script],
        {
          cwd: dir,
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            GITHUB_OUTPUT: output,
            GITHUB_REPOSITORY: "acme/widgets",
            GITHUB_SERVER_URL: "https://github.com",
            GITHUB_RUN_ID: "99",
            GITHUB_STEP_SUMMARY: join(dir, "summary"),
            ITEM: "7",
            FIX_COMMENT: fixComment,
            WINCH_TOKEN_EXPIRES_AT: end,
          },
          encoding: "utf8",
        },
      );
      return {
        run,
        written: readFileSync(output, "utf8"),
        calls: readFileSync(log, "utf8").trimEnd().split("\n"),
        summaries: readFileSync(join(dir, "summaries"), "utf8"),
      };
    }
    const ask = "winch .winch/bin/winch.mjs run 7 --until review --wait-checks";
    const settle = "winch .winch/bin/winch.mjs run 7 --until review";
    const person =
      "gh api repos/acme/widgets/issues/7/labels -f labels[]=winch:needs-human";
    const failed = (exit: number) =>
      `gh api repos/acme/widgets/issues/7/comments -f body=winch: the wait for the required checks ended with exit ${exit} in https://github.com/acme/widgets/actions/runs/99. Nothing goes on by itself: a person looks at that run and the pull request, then takes the label winch:needs-human off the item and starts the run again.`;

    it("asks again every two minutes while only required checks that run keep the merge, and ends with the merge", () => {
      const { run, written, calls } = waitingRun([6, 6, 0]);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(written, "exit=0\n");
      assert.deepEqual(calls, [ask, "sleep 120", ask, "sleep 120", ask]);
    });

    it("waits for nothing when the first answer is not exit 6", () => {
      for (const exit of [0, 1, 3, 4, 5]) {
        assert.deepEqual(waitingRun([exit]).calls, [ask], `exit ${exit}`);
      }
    });

    it("leaves the job's summary to the first call", () => {
      assert.equal(waitingRun([6, 6, 0]).summaries, `${ask.slice(6)}\n`);
      assert.equal(
        waitingRun([6, 0], { minutes: 10 }).summaries,
        `${ask.slice(6)}\n`,
      );
    });

    it("tells a person when a call of the wait fails, with the label and the run's address, and fails the job", () => {
      for (const label of [0, 1]) {
        const { run, written, calls } = waitingRun([6, 1], { label });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.equal(written, "exit=1\n");
        assert.deepEqual(calls, [ask, "sleep 120", ask, person, failed(1)]);
      }
    });

    for (const exit of [3, 4, 5]) {
      it(`ends the wait on exit ${exit} and hands it on as without a wait`, () => {
        const { run, written, calls } = waitingRun([6, exit]);
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(written, `exit=${exit}\n`);
        assert.deepEqual(calls, [ask, "sleep 120", ask]);
      });
    }

    it("stops waiting after 20 times: the label first, then one call without the option", () => {
      const { run, written, calls } = waitingRun([
        ...Array<number>(21).fill(6),
        0,
      ]);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(written, "exit=0\n");
      assert.deepEqual(calls, [
        ask,
        ...Array.from({ length: 20 }, () => ["sleep 120", ask]).flat(),
        person,
        settle,
      ]);
    });

    it("lets no wait go into the last ten minutes of the token's hour, by the clock before each one", () => {
      for (const [minutes, waits] of [
        [10, 0],
        [11, 0],
        [12, 1],
        [13, 1],
        [14, 2],
        [20, 5],
      ] as const) {
        const sixes = Array<number>(waits + 1).fill(6);
        assert.deepEqual(
          waitingRun([...sixes, 0], { minutes }).calls,
          [
            ask,
            ...Array.from({ length: waits }, () => ["sleep 120", ask]).flat(),
            person,
            settle,
          ],
          `${minutes} minutes`,
        );
      }
    });

    it("does not wait when the token's end cannot be read: a person looks", () => {
      const { calls } = waitingRun([6, 0], { end: "unreadable" });
      assert.deepEqual(calls, [ask, person, settle]);
    });

    it("gives the last call of the wait even when the label could not be set, and then fails the job", () => {
      const { run, calls } = waitingRun([6, 0], { minutes: 10, label: 1 });
      assert.equal(run.status, 1);
      assert.deepEqual(calls, [ask, person, settle]);
      assert.match(
        run.stdout,
        /^::error::the wait for the required checks ended, and the label winch:needs-human could not be set/m,
      );
    });

    it("hands on the code of the last call when the label could not be set and winch failed or goes on", () => {
      for (const [exit, status] of [
        [1, 1],
        [4, 0],
      ] as const) {
        const { run, written } = waitingRun([6, exit], {
          minutes: 10,
          label: 1,
        });
        assert.equal(run.status, status, `exit ${exit}`);
        assert.equal(written, `exit=${exit}\n`);
      }
    });

    it("names the comment of a /winch fix start in the first call alone, which takes the order", () => {
      const { calls } = waitingRun([6, 0], { fixComment: "4242" });
      assert.deepEqual(calls, [
        "winch .winch/bin/winch.mjs run 7 --fix-comment 4242 --until review --wait-checks",
        "sleep 120",
        ask,
      ]);
      const last = waitingRun([6, 0], { minutes: 10, fixComment: "4242" });
      assert.equal(last.calls.at(-1), settle);
    });

    it("stops workflow commands while winch runs, with a marker no one can guess", () => {
      const { run } = winchRun(1);
      const lines = run.stdout.trimEnd().split("\n");
      const start = /^::stop-commands::([0-9a-f]{32})$/.exec(lines[0] ?? "");
      assert.ok(start, run.stdout);
      assert.equal(lines.at(-1), `::${start[1]}::`);
      assert.notEqual(winchRun(1).run.stdout, run.stdout);
    });
  });
  describe("the commit identity", () => {
    const script = runOf(job, "Commit identity");

    function identify(slug: string, gh: GhAnswer) {
      const { dir, git } = repository();
      const run = shell(
        script,
        { APP_SLUG: slug, GH_TOKEN: "test-token-not-real", ...gitEnv(dir) },
        { cwd: dir, gh },
      );
      return {
        run,
        name: git("config", "--get", "user.name"),
        email: git("config", "--get", "user.email"),
      };
    }

    it("is the app's bot account, with the id GitHub gives for it", () => {
      const { run, name, email } = identify("acme-bot", { out: "4242" });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(run.calls, "api users/acme-bot[bot] --jq .id\n");
      assert.equal(name.out, "acme-bot[bot]");
      assert.equal(email.out, "4242+acme-bot[bot]@users.noreply.github.com");
    });

    for (const slug of ["", "Acme", "acme bot", "acme;x", "-acme", "acme\nx"]) {
      it(`refuses the slug ${JSON.stringify(slug)} before asking GitHub`, () => {
        const { run, name } = identify(slug, { out: "4242" });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.equal(
          run.stdout,
          "::error::the token step returned no usable app slug\n",
        );
        assert.equal(run.calls, "");
        assert.notEqual(name.status, 0);
      });
    }

    for (const id of ["", "abc", "0", "-1", "12\n13"]) {
      it(`refuses the id ${JSON.stringify(id)} and writes no identity`, () => {
        const { run, name } = identify("acme-bot", { out: id });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.equal(
          run.stdout,
          "::error::GitHub returned no user id for the app's bot account\n",
        );
        assert.notEqual(name.status, 0);
      });
    }

    it("writes no identity when GitHub does not answer", () => {
      const { run, name } = identify("acme-bot", {
        err: "HTTP 502: Bad Gateway",
        exit: 1,
      });
      assert.notEqual(run.status, 0);
      assert.notEqual(name.status, 0);
    });
  });

  describe("the steps after the checkout, in the clone the pinned checkout makes", () => {
    // The second checkout, with the app token: the steps from there to winch check are run here.
    const checkoutAt = job.steps
      .map(
        (candidate) => candidate.uses?.startsWith("actions/checkout@") === true,
      )
      .lastIndexOf(true);
    const checkAt = job.steps.findIndex(
      (candidate) => candidate.name === "winch check",
    );
    // The installs come before the token and are not run here. TODO(owner): the clone below still mirrors the
    // checkout's commands for fetch-depth 1; the template now asks for 0 (#76, point 7).
    const notRun: string[] = [];
    const values: Record<string, string> = {
      GH_TOKEN: "test-token-not-real",
      APP_SLUG: "acme-bot",
      ANTHROPIC_API_KEY: "test-value",
    };
    let program: string | undefined;

    /** The program as a release ships it: the bundle `scripts/build.ts` builds from this repository's sources. */
    function bundle(): string {
      if (program === undefined) {
        const out = join(freshDir(), "winch.mjs");
        const build = spawnSync(process.execPath, ["scripts/build.ts", out], {
          cwd: fileURLToPath(root),
          encoding: "utf8",
        });
        assert.equal(build.status, 0, build.stderr);
        program = out;
      }
      return program;
    }

    /**
     * An origin whose default branch holds the setup and the program, and a clone of it made with the git
     * commands actions/checkout ran at the pinned commit in this repository's CI (run 47685029321, job
     * `node 22`): main fetched one commit deep into refs/remotes/origin/main and checked out as main, the
     * credentials in a file outside the clone that includeIf entries name.
     */
    function checkoutClone(defaultBranch: string) {
      const dir = freshDir();
      const home = join(dir, "home");
      const runnerTemp = join(dir, "runner-temp");
      const origin = join(dir, "origin.git");
      const seed = join(dir, "seed");
      const work = join(dir, "work");
      for (const path of [home, runnerTemp, join(seed, ".winch", "bin")]) {
        mkdirSync(path, { recursive: true });
      }
      const git = (cwd: string, ...args: string[]) => {
        const run = spawnSync("git", args, {
          cwd,
          env: { PATH: process.env.PATH ?? "", ...gitEnv(home) },
          encoding: "utf8",
        });
        assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
        return run.stdout.trim();
      };

      git(dir, "init", "-q", "--bare", origin);
      git(origin, "symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`);
      git(dir, "init", "-q", seed);
      writeFileSync(join(seed, ".winch", "setup.yaml"), ANTHROPIC_ON_CI);
      copyFileSync(bundle(), join(seed, ".winch", "bin", "winch.mjs"));
      git(seed, "add", ".winch");
      git(seed, "commit", "-q", "-m", "setup");
      git(seed, "commit", "-q", "--allow-empty", "-m", "second");
      const branches = [...new Set(["main", defaultBranch])];
      git(
        seed,
        "push",
        "-q",
        origin,
        ...branches.map((branch) => `HEAD:refs/heads/${branch}`),
      );
      const sha = git(origin, "rev-parse", "refs/heads/main");

      const credentials = join(runnerTemp, "git-credentials-test.config");
      const containerCredentials =
        "/github/runner_temp/git-credentials-test.config";
      git(dir, "init", work);
      git(work, "remote", "add", "origin", pathToFileURL(origin).href);
      git(work, "config", "--local", "gc.auto", "0");
      git(
        dir,
        "config",
        "--file",
        credentials,
        "http.https://github.com/.extraheader",
        "AUTHORIZATION: basic dGVzdC10b2tlbi1ub3QtcmVhbA==",
      );
      const includes: [string, string][] = [
        [join(work, ".git"), credentials],
        [join(work, ".git", "worktrees", "*"), credentials],
        ["/github/workspace/.git", containerCredentials],
        ["/github/workspace/.git/worktrees/*", containerCredentials],
      ];
      for (const [gitdir, path] of includes) {
        git(work, "config", "--local", `includeIf.gitdir:${gitdir}.path`, path);
      }
      git(
        work,
        "-c",
        "protocol.version=2",
        "fetch",
        "--no-tags",
        "--prune",
        "--no-recurse-submodules",
        "--depth=1",
        "origin",
        `+${sha}:refs/remotes/origin/main`,
      );
      git(
        work,
        "checkout",
        "--progress",
        "--force",
        "-B",
        "main",
        "refs/remotes/origin/main",
      );
      assert.equal(git(work, "rev-parse", "--is-shallow-repository"), "true");
      assert.equal(
        git(work, "for-each-ref", "--format=%(refname)", "refs/remotes"),
        "refs/remotes/origin/main",
      );
      return { work, home, sha, git };
    }

    /**
     * Runs the `run:` blocks after the checkout up to `winch check` as a runner does, one shell each, with
     * the runner's markers and no machine git configuration, and stops at the first that fails.
     */
    function runSteps(work: string, home: string) {
      const range = job.steps.slice(checkoutAt + 1, checkAt + 1);
      const skipped = (candidate: Step) =>
        candidate.run === undefined || notRun.includes(candidate.name ?? "");
      assert.deepEqual(
        range
          .filter(skipped)
          .map((candidate) => candidate.name ?? candidate.uses?.split("@")[0]),
        notRun,
      );
      const ran: { name: string; status: number | null; out: string }[] = [];
      for (const candidate of range) {
        if (skipped(candidate)) continue;
        const env: Record<string, string> = {
          GITHUB_ACTIONS: "true",
          CI: "true",
          HOME: home,
          GIT_CONFIG_GLOBAL: devNull,
          GIT_CONFIG_NOSYSTEM: "1",
        };
        for (const name of Object.keys(candidate.env ?? {})) {
          const value = values[name];
          assert.ok(value !== undefined, `${candidate.name}: ${name}`);
          env[name] = value;
        }
        const run = shell(candidate.run ?? "", env, {
          cwd: work,
          gh: { out: "4242" },
          // winch check looks for the agent's command on PATH (#21).
          claude: candidate.name === "winch check",
        });
        ran.push({
          name: candidate.name ?? "",
          status: run.status,
          out: run.stdout + run.stderr,
        });
        if (run.status !== 0) break;
      }
      return ran;
    }

    it("leaves winch check passing from the program the clone holds", () => {
      const { work, home, sha, git } = checkoutClone("main");
      const ran = runSteps(work, home);
      for (const { name, status, out } of ran) {
        assert.equal(status, 0, `${name}: ${out}`);
      }
      const last = ran.at(-1);
      assert.equal(last?.name, "winch check");
      assert.match(
        last?.out ?? "",
        new RegExp(
          `^Setup: \\.winch/setup\\.yaml from origin/main at ${sha}$`,
          "m",
        ),
      );
      assert.match(
        last?.out ?? "",
        /^Can start without a human: yes, ANTHROPIC_API_KEY is set and claude is on PATH$/m,
      );
      assert.equal(
        git(work, "symbolic-ref", "refs/remotes/origin/HEAD"),
        "refs/remotes/origin/main",
      );
      assert.equal(git(work, "rev-parse", "--is-shallow-repository"), "true");
    });

    it("stops before winch check when origin's default branch is not the branch the checkout fetched", () => {
      const { work, home } = checkoutClone("trunk");
      const ran = runSteps(work, home);
      const last = ran.at(-1);
      assert.equal(last?.name, "Default branch");
      assert.notEqual(last?.status, 0);
      assert.match(last?.out ?? "", /refs\/remotes\/origin\/trunk/);
      for (const { name, status, out } of ran.slice(0, -1)) {
        assert.equal(status, 0, `${name}: ${out}`);
      }
      const head = spawnSync(
        "git",
        ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
        {
          cwd: work,
          env: { PATH: process.env.PATH ?? "", ...gitEnv(home) },
        },
      );
      assert.equal(head.status, 1);
    });
  });

  it("pins the with: map of every step of run and the text of every block no test runs", () => {
    assertPins(job, [
      [
        "Token end",
        null,
        `echo "at=$(date -u -d '+60 minutes' +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_OUTPUT"`,
      ],
      [
        "actions/checkout",
        { "fetch-depth": 0, "persist-credentials": false },
        null,
      ],
      [
        "actions/setup-node",
        { "node-version": 24, "package-manager-cache": false },
        null,
      ],
      [
        "Tools",
        null,
        [
          "npm install -g @anthropic-ai/claude-code@2.1.337",
          "claude --version",
          "marker=$(openssl rand -hex 16)",
          'echo "::stop-commands::$marker"',
          "node .winch/bin/winch.mjs --version",
          'echo "::$marker::"',
        ].join("\n"),
      ],
      [
        "Install dependencies",
        null,
        [
          'if [ -n "$WINCH_INSTALL" ]; then',
          '  bash -euo pipefail -c "$WINCH_INSTALL"',
          "fi",
        ].join("\n"),
      ],
      ["actions/create-github-app-token", appStep(job)?.with ?? null, null],
      [
        "actions/checkout",
        { token: appToken, "fetch-depth": 0, clean: false },
        null,
      ],
      ["Commit identity", null, RUNS],
      ["Default branch", null, RUNS],
      ["winch check", null, RUNS],
      ["winch run", null, RUNS],
    ]);
    assert.deepEqual(step(job, "winch run").env, {
      ITEM: itemOut,
      FIX_COMMENT: expression("needs.route.outputs.fix-comment"),
      REPUBLISHED: expression("needs.route.outputs.republished"),
      GITHUB_TOKEN: appToken,
      ANTHROPIC_API_KEY: engineKey,
      WINCH_TOKEN_EXPIRES_AT: expression("steps.end.outputs.at"),
    });
  });

  it("pins Claude Code to one exact version in run and review", () => {
    for (const [name, label] of [
      ["run", "Tools"],
      ["review", "Claude Code"],
    ] as const) {
      assert.match(
        runOf(jobs[name] as Job, label),
        /^npm install -g @anthropic-ai\/claude-code@2\.1\.337$/m,
      );
    }
  });

  /**
   * Runs one `run:` block as a runner does, with a stand-in `node` that records its arguments, the names of
   * its environment and the files it is given, prints text holding a workflow command and exits with `exit`,
   * and a stand-in `gh` that records its arguments.
   */
  function block(
    script: string,
    env: Record<string, string>,
    options: {
      exit?: number;
      exits?: number[];
      cwd?: string;
      writes?: number;
      ghExits?: number[];
    } = {},
  ) {
    const dir = freshDir();
    const bin = join(dir, "bin");
    const output = join(dir, "github-output");
    const temp = join(dir, "runner-temp");
    mkdirSync(bin);
    mkdirSync(temp);
    writeFileSync(output, "");
    const node = [
      "#!/bin/bash",
      `printf '%s\\n' "$*" >> '${join(dir, "args")}'`,
      `env | cut -d = -f 1 | sort > '${join(dir, "env")}'`,
      // The file argument winch gets: kept as it stood when winch started.
      `for arg in "$@"; do case "$arg" in "${temp}"/*) if [ -f "$arg" ]; then cp "$arg" '${join(dir, "given")}'; fi ;; esac; done`,
      options.writes === undefined
        ? ""
        : `head -c ${options.writes} /dev/zero | tr '\\0' x > "\${@: -1}"`,
      "echo 'agent text'",
      "echo '::warning::x' >&2",
      // `exits`: one exit code per call, in order; `exit` for every call after them.
      `n=$(cat '${join(dir, "calls")}' 2> /dev/null || echo 0); echo $((n + 1)) > '${join(dir, "calls")}'`,
      `codes=(${(options.exits ?? []).join(" ")})`,
      `exit "\${codes[$n]:-${options.exit ?? 0}}"`,
      "",
    ].join("\n");
    writeFileSync(join(bin, "node"), node);
    writeFileSync(
      join(bin, "sleep"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(dir, "sleep.log")}'\n`,
    );
    chmodSync(join(bin, "sleep"), 0o755);
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/bash",
        `printf '%s\\n' "$*" >> '${join(dir, "gh.log")}'`,
        // `ghExits`: one exit code per call, in order; 0 for every call after them.
        `n=$(cat '${join(dir, "gh.calls")}' 2> /dev/null || echo 0); echo $((n + 1)) > '${join(dir, "gh.calls")}'`,
        `codes=(${(options.ghExits ?? []).join(" ")})`,
        `exit "\${codes[$n]:-0}"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "node"), 0o755);
    chmodSync(join(bin, "gh"), 0o755);
    const run = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-c", script],
      {
        cwd: options.cwd ?? dir,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "acme/widgets",
          RUNNER_TEMP: temp,
          ...env,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    const read = (name: string) =>
      existsSync(join(dir, name))
        ? readFileSync(join(dir, name), "utf8")
        : null;
    return {
      run,
      temp,
      written: readFileSync(output, "utf8"),
      args: read("args"),
      env: read("env"),
      given: read("given"),
      calls: read("gh.log") ?? "",
      slept: read("sleep.log") ?? "",
    };
  }

  const sha256 = (content: string) =>
    createHash("sha256").update(content).digest("hex");

  /** The id git gives `content` as a file. */
  const blobOf = (content: string) => {
    const hashed = spawnSync("git", ["hash-object", "--stdin"], {
      input: content,
      encoding: "utf8",
    });
    assert.equal(hashed.status, 0, hashed.stderr);
    return hashed.stdout.trim();
  };

  /** A clone whose origin holds the item branch of item 7, with `review` as its review.md when given. */
  function itemClone(review: string | null) {
    const dir = freshDir();
    const home = join(dir, "home");
    const origin = join(dir, "origin.git");
    const seed = join(dir, "seed");
    const work = join(dir, "work");
    mkdirSync(home);
    const env = { PATH: process.env.PATH ?? "", ...gitEnv(home) };
    const git = (cwd: string, ...args: string[]) => {
      const run = spawnSync("git", args, { cwd, env, encoding: "utf8" });
      assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
      return run.stdout.trim();
    };
    git(dir, "init", "-q", "--bare", origin);
    git(dir, "init", "-q", "-b", "main", seed);
    git(seed, "commit", "-q", "--allow-empty", "-m", "start");
    git(seed, "switch", "-q", "-c", "winch/7-add-a-greeting");
    const folder = join(seed, ".winch", "items", "7-add-a-greeting");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "requirements.md"), "Greet.\n");
    if (review !== null) writeFileSync(join(folder, "review.md"), review);
    git(seed, "add", ".winch");
    git(seed, "commit", "-q", "-m", "item");
    git(seed, "push", "-q", origin, "main", "winch/7-add-a-greeting");
    git(dir, "clone", "-q", "-b", "main", pathToFileURL(origin).href, work);
    return { work, env: gitEnv(home) };
  }

  const REVIEW = "verdict: request-changes\nMARKER-OF-THE-REVIEW\n";

  describe("a verdict published again after exit 5 (#76)", () => {
    const script = runOf(job, "winch run");

    it("publishes once more on the first wait, and on a wait for another review.md", () => {
      const { work, env } = itemClone(REVIEW);
      for (const republished of ["", sha256("another review\n")]) {
        const { run, written, calls } = block(
          script,
          { ...env, ITEM: "7", FIX_COMMENT: "", REPUBLISHED: republished },
          { exit: 5, cwd: work },
        );
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(written, "exit=5\n");
        assert.equal(calls, "");
      }
    });

    it("stops for a person when the run waits again on the review.md it just published again", () => {
      const { work, env } = itemClone(REVIEW);
      const { run, written, calls } = block(
        script,
        { ...env, ITEM: "7", FIX_COMMENT: "", REPUBLISHED: sha256(REVIEW) },
        { exit: 5, cwd: work },
      );
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(written, "exit=5\n");
      const lines = calls.trimEnd().split("\n");
      assert.equal(lines.length, 2, calls);
      assert.equal(
        lines[0],
        "api repos/acme/widgets/issues/7/labels -f labels[]=winch:needs-human",
      );
      assert.match(
        lines[1] ?? "",
        /^api repos\/acme\/widgets\/issues\/7\/comments -f body=winch: the run waits again for the verdict of the same review\.md, /,
      );
      assert.doesNotMatch(calls, /MARKER|agent text|\/winch /);
      const out = run.stdout.trimEnd().split("\n");
      assert.equal(
        out.at(-1),
        "::error::the run waits again for the verdict the workflow just published again: stopped for a person",
      );
      // The stop is read as a workflow command: it comes after the block that winch ran in.
      const start = /^::stop-commands::([0-9a-f]{32})$/.exec(out[0] ?? "");
      assert.ok(start, run.stdout);
      assert.equal(out.at(-2), `::${start[1]}::`);
    });

    it("never stops on another exit code, nor without one review.md on the item branch", () => {
      const { work, env } = itemClone(REVIEW);
      for (const exit of [0, 3, 4]) {
        const { run, calls } = block(
          script,
          { ...env, ITEM: "7", FIX_COMMENT: "", REPUBLISHED: sha256(REVIEW) },
          { exit, cwd: work },
        );
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(calls, "");
      }
      const bare = itemClone(null);
      const { run, calls } = block(
        script,
        { ...bare.env, ITEM: "7", FIX_COMMENT: "", REPUBLISHED: sha256("") },
        { exit: 5, cwd: bare.work },
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(calls, "");
    });

    it("takes the dispatch's review.md hash only as 64 hex digits, and prints no other value", () => {
      const good = sha256(REVIEW);
      const { run, written } = routeRun(
        { EVENT: "repository_dispatch", DISPATCHED: "7", REPUBLISHED: good },
        [],
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(written, `republished=${good}\nitem=7\nkind=run\n`);
      for (const value of [
        good.toUpperCase(),
        good.slice(1),
        `${good}0`,
        `${good}\nkind=close`,
        "::warning::MARKER",
      ]) {
        const refused = routeRun(
          { EVENT: "repository_dispatch", DISPATCHED: "7", REPUBLISHED: value },
          [],
        );
        assert.equal(refused.run.status, 1, value);
        assert.equal(refused.written, "");
        assert.equal(
          refused.run.stdout,
          "::error::the dispatch's republished must be a SHA-256 in hex\n",
        );
        assert.doesNotMatch(refused.run.stderr, /MARKER/);
      }
    });

    it("publishes the review.md committed on the item branch, and names it to the next start", () => {
      const publish = jobs.publish as Job;
      const { work, env } = itemClone(REVIEW);
      const { run, written, args, given, temp } = block(
        runOf(publish, "winch publish-review"),
        { ...env, ITEM: "7", REVIEW_JOB: "skipped", RUN_EXIT: "5" },
        { cwd: work },
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(
        args,
        `.winch/bin/winch.mjs publish-review 7 ${temp}/review/review.md\n`,
      );
      assert.equal(given, REVIEW);
      assert.equal(written, `republished=${sha256(REVIEW)}\n`);
    });

    it("publishes nothing without a review job or exit 5, and nothing without the branch's review.md", () => {
      const publish = jobs.publish as Job;
      const cases: [string, string, string | null, string][] = [
        [
          "skipped",
          "0",
          REVIEW,
          "::error::neither a review nor exit 5 of run: nothing to publish",
        ],
        [
          "failure",
          "4",
          REVIEW,
          "::error::neither a review nor exit 5 of run: nothing to publish",
        ],
        [
          "skipped",
          "5",
          null,
          "::error::no one item branch on origin holds one review.md of the item: nothing to publish",
        ],
      ];
      for (const [reviewJob, exit, review, error] of cases) {
        const { work, env } = itemClone(review);
        const { run, written, args } = block(
          runOf(publish, "winch publish-review"),
          { ...env, ITEM: "7", REVIEW_JOB: reviewJob, RUN_EXIT: exit },
          { cwd: work },
        );
        assert.equal(run.status, 1, `${reviewJob} ${exit}: ${run.stdout}`);
        assert.equal(run.stdout, `${error}\n`);
        assert.equal(args, null);
        assert.equal(written, "");
      }
    });

    it("publishes the review job's file as it was handed over, and names nothing to the next start", () => {
      const publish = jobs.publish as Job;
      const { run, written, args, temp } = block(
        runOf(publish, "winch publish-review"),
        { ITEM: "7", REVIEW_JOB: "success", RUN_EXIT: "4" },
        { exit: 0 },
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(
        args,
        `.winch/bin/winch.mjs publish-review 7 ${temp}/review/review.md\n`,
      );
      assert.equal(written, "");
      assert.equal(
        block(
          runOf(publish, "winch publish-review"),
          { ITEM: "7", REVIEW_JOB: "success", RUN_EXIT: "4" },
          { exit: 1 },
        ).run.status,
        1,
      );
    });

    it("hands the hash on with the dispatch after a verdict published again, and only then", () => {
      const next = jobs.continue as Job;
      assert.deepEqual(step(next, "Dispatch").env, {
        ITEM: itemOut,
        REPUBLISHED: expression("needs.publish.outputs.republished"),
        REPO: expression("github.repository"),
        GH_TOKEN: appToken,
      });
      const hash = sha256(REVIEW);
      for (const [republished, expected] of [
        [
          "",
          "api repos/acme/widgets/dispatches -f event_type=winch-run -f client_payload[item]=7\n",
        ],
        [
          hash,
          `api repos/acme/widgets/dispatches -f event_type=winch-run -f client_payload[item]=7 -f client_payload[republished]=${hash}\n`,
        ],
      ] as const) {
        const { run, calls } = block(runOf(next, "Dispatch"), {
          ITEM: "7",
          REPUBLISHED: republished,
          REPO: "acme/widgets",
          GH_TOKEN: "test-token-not-real",
        });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(calls, expected);
      }
      assert.deepEqual((jobs.publish as Job & { outputs?: unknown }).outputs, {
        republished: expression("steps.publish.outputs.republished"),
      });
      assert.equal(
        (route as Job & { outputs?: Record<string, unknown> }).outputs
          ?.republished,
        expression("steps.item.outputs.republished"),
      );
    });
  });

  describe("the review job's winch run", () => {
    const review = jobs.review as Job;
    const script = runOf(review, "winch run");

    for (const [exit, status] of [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 0],
      [4, 0],
      [5, 5],
    ] as const) {
      it(`ends the run before a fix, hands exit ${exit} on and ends the step with ${status}`, () => {
        const { run, written, args } = block(
          script,
          { ITEM: "7", ...gitEnv(freshDir()) },
          { exit, cwd: repository().dir },
        );
        assert.equal(run.status, status, run.stdout + run.stderr);
        assert.equal(written, `before=\nexit=${exit}\n`);
        assert.equal(args, ".winch/bin/winch.mjs run 7 --until fix\n");
      });
    }

    it("notes the blob of the review.md the item branch held before the run, and none without one", () => {
      for (const [review, before] of [
        [REVIEW, blobOf(REVIEW)],
        [null, ""],
      ] as const) {
        const { work, env } = itemClone(review);
        const { run, written } = block(
          script,
          { ...env, ITEM: "7" },
          { cwd: work },
        );
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(written, `before=${before}\nexit=0\n`);
      }
    });

    it("says whether it left a review.md for publish", () => {
      const file = runOf(review, "Review file");
      const dir = freshDir();
      const without = block(file, { ITEM: "7" }, { cwd: dir });
      assert.equal(without.run.status, 0, without.run.stderr);
      assert.equal(without.written, "");
      mkdirSync(join(dir, ".winch", "items", "7-add-a-greeting"), {
        recursive: true,
      });
      writeFileSync(
        join(dir, ".winch", "items", "7-add-a-greeting", "review.md"),
        REVIEW,
      );
      // The review.md the item branch held before the run: not this run's, handed over to nobody (finding 2).
      const unchanged = block(
        file,
        { ITEM: "7", BEFORE: blobOf(REVIEW) },
        { cwd: dir },
      );
      assert.equal(unchanged.run.status, 0, unchanged.run.stderr);
      assert.equal(unchanged.written, "");
      const withFile = block(
        file,
        { ITEM: "7", BEFORE: blobOf("an earlier review\n") },
        { cwd: dir },
      );
      assert.equal(withFile.written, "review=true\n");
      const first = block(file, { ITEM: "7", BEFORE: "" }, { cwd: dir });
      assert.equal(first.written, "review=true\n");
      assert.equal(
        readFileSync(join(withFile.temp, "review", "review.md"), "utf8"),
        REVIEW,
      );
      assert.deepEqual((review as Job & { outputs?: unknown }).outputs, {
        exit: expression("steps.review.outputs.exit"),
        "runs-asked": expression("steps.review.outputs.runs-asked"),
        review: expression("steps.file.outputs.review"),
      });
    });
  });

  describe("the requested runs and their hand-back (#75)", () => {
    const reproduce = jobs.reproduce as Job;
    const handBack = jobs["hand-back"] as Job;
    const fileVariables = [
      "BASH_ENV",
      "GITHUB_ENV",
      "GITHUB_OUTPUT",
      "GITHUB_PATH",
      "GITHUB_STATE",
      "GITHUB_STEP_SUMMARY",
    ];
    const stepFiles = (dir: string) =>
      Object.fromEntries(fileVariables.map((name) => [name, join(dir, name)]));

    it("runs on Linux, with no secret in reach and no registry token from setup-node", () => {
      assert.match(reproduce["runs-on"] ?? "", /^ubuntu-/);
      for (const part of reproduce.steps) {
        assert.ok(!("registry-url" in (part.with ?? {})), json(part));
      }
      assert.deepEqual(step(reproduce, "Requested runs").env, {
        ITEM: itemOut,
        WINCH_INSTALL: expression("vars.WINCH_INSTALL"),
      });
    });

    it("gives neither the install nor winch reproduce a file through which a step reaches the runner", () => {
      const dir = freshDir();
      const files = stepFiles(dir);
      const { run, env } = block(
        runOf(reproduce, "Requested runs"),
        {
          ...files,
          GITHUB_OUTPUT: files.GITHUB_OUTPUT ?? "",
          ITEM: "7",
          WINCH_INSTALL: `env | cut -d = -f 1 | sort > '${join(dir, "install-env")}'`,
        },
        { writes: 10 },
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      for (const seen of [
        env ?? "",
        readFileSync(join(dir, "install-env"), "utf8"),
      ]) {
        const names = seen.split("\n");
        assert.ok(names.includes("ITEM"), seen);
        for (const name of fileVariables)
          assert.ok(!names.includes(name), name);
      }
    });

    it("hands the output on as one line of base64, and none over 64 KiB", () => {
      const script = runOf(reproduce, "Requested runs");
      const small = block(
        script,
        { ITEM: "7", WINCH_INSTALL: "" },
        { writes: 65536 },
      );
      assert.equal(small.run.status, 0, small.run.stderr);
      assert.equal(
        small.args,
        `../program/.winch/bin/winch.mjs reproduce 7 ${small.temp}/run-result.md\n`,
      );
      assert.equal(
        small.written,
        `result=${Buffer.from("x".repeat(65536)).toString("base64")}\n`,
      );
      const large = block(
        script,
        { ITEM: "7", WINCH_INSTALL: "" },
        { writes: 65537 },
      );
      assert.equal(large.run.status, 0, large.run.stderr);
      assert.equal(large.written, "");
      const refused = block(
        script,
        { ITEM: "7", WINCH_INSTALL: "" },
        { exit: 1 },
      );
      assert.equal(refused.run.status, 1);
      assert.equal(refused.written, "");
    });

    it("tells winch hand-back how reproduce ended, and hands over only output that decodes", () => {
      const script = runOf(handBack, "winch hand-back");
      assert.deepEqual(step(handBack, "winch hand-back").env, {
        ITEM: itemOut,
        RESULT: expression("needs.reproduce.outputs.result"),
        WINCH_REPRODUCE_RESULT: expression("needs.reproduce.result"),
        GITHUB_TOKEN: appToken,
      });
      const text = "# Runs\nexit 0\n";
      const cases: [string, string | null][] = [
        [Buffer.from(text).toString("base64"), text],
        ["", null],
        ["%%% not base64", null],
      ];
      for (const [result, expected] of cases) {
        const { run, args, given, temp } = block(script, {
          ITEM: "7",
          RESULT: result,
          WINCH_REPRODUCE_RESULT: "failure",
        });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(
          args,
          `.winch/bin/winch.mjs hand-back 7 ${temp}/run-result.md\n`,
        );
        assert.equal(given, expected, result);
      }
    });
  });

  it("stops workflow commands around every step that runs winch, in every job", () => {
    // One name for both filters: a wrong one leaves `steps` empty, so the test fails.
    const program = "winch.mjs";
    const steps: string[] = [];
    for (const [name, candidate] of each()) {
      for (const part of candidate.steps) {
        const lines = (part.run ?? "").split("\n").map((line) => line.trim());
        if (!lines.some((line) => line.includes(program))) continue;
        steps.push(`${name}: ${part.name}`);
        const start = lines.indexOf('echo "::stop-commands::$marker"');
        const end = lines.indexOf('echo "::$marker::"');
        assert.ok(start > 0 && end > start, `${name}: ${part.name}`);
        assert.equal(lines[start - 1], "marker=$(openssl rand -hex 16)");
        lines.forEach((line, at) => {
          if (line.includes(program)) {
            assert.ok(at > start && at < end, `${name}: ${part.name}: ${line}`);
          }
          if (at > start && at < end) {
            assert.doesNotMatch(line, /^echo "::/, `${name}: ${part.name}`);
          }
        });
      }
    }
    assert.deepEqual(steps, [
      "run: Tools",
      "run: winch check",
      "run: winch run",
      "review: winch run",
      "reproduce: Requested runs",
      "hand-back: winch hand-back",
      "publish: winch publish-review",
      "close: winch close",
    ]);
    // Run, not only read: winch's output, a workflow command among it, falls inside the block.
    for (const [name, label] of [
      ["run", "winch check"],
      ["review", "winch run"],
      ["close", "winch close"],
    ] as const) {
      // review's block reads the item branch with git first: it runs in a checkout.
      const { run } = block(
        runOf(jobs[name] as Job, label),
        { ITEM: "7", ...gitEnv(freshDir()) },
        { cwd: repository().dir },
      );
      const out = run.stdout.trimEnd().split("\n");
      const marker = /^::stop-commands::([0-9a-f]{32})$/.exec(out[0] ?? "");
      assert.ok(marker, `${name}: ${run.stdout}`);
      assert.equal(out.at(-1), `::${marker[1]}::`, name);
    }
  });

  it("names no repository and says which names are fixed", () => {
    for (const name of [
      "lucaskasprzyk",
      "winch-cli",
      "sdlc-ci-lab",
      "winch-author-lab",
    ]) {
      assert.ok(!source.includes(name), name);
    }
    const head = source.slice(0, source.indexOf("\nname:"));
    for (const name of [
      "`winch:run`",
      "`/winch answer`",
      "`/winch fix`",
      "ANTHROPIC_API_KEY",
      "`.winch/bin/winch.mjs`",
      "AUTHOR_APP_CLIENT_ID",
      "AUTHOR_APP_PRIVATE_KEY",
      "REVIEWER_APP_CLIENT_ID",
      "REVIEWER_APP_PRIVATE_KEY",
      "WINCH_INSTALL",
      "`winch-run`",
      "`client_payload.republished`",
      "`winch:needs-human`",
    ]) {
      assert.ok(head.includes(name), name);
    }
  });

  describe("every job, pinned in full (#76)", () => {
    interface StepPin {
      name: string | null;
      uses: string | null;
      id: string | null;
      if: string | null;
      with: Record<string, unknown> | null;
      env: Record<string, unknown> | null;
      run: string | null;
    }
    /** The commit identity: run by a test in `run`, the same text in every other job that commits. */
    const identity = runOf(job, "Commit identity").trim();
    const PINS: Record<string, StepPin[]> = {
      route: [
        {
          name: "Item reference",
          uses: null,
          id: "item",
          if: null,
          with: null,
          env: {
            EVENT: expression("github.event_name"),
            REPO: expression("github.repository"),
            ISSUE: expression("github.event.issue.number"),
            PULL_REQUEST: expression("github.event.issue.pull_request.url"),
            DISPATCHED: expression("github.event.client_payload.item"),
            REPUBLISHED: expression("github.event.client_payload.republished"),
            HEAD_REF: expression("github.event.pull_request.head.ref"),
            COMMENT_ID: expression("github.event.comment.id"),
            COMMENT_BODY: expression("github.event.comment.body"),
            GH_TOKEN: expression("github.token"),
          },
          run: RUNS,
        },
      ],
      run: [
        {
          name: "Token end",
          uses: null,
          id: "end",
          if: null,
          with: null,
          env: null,
          run: [
            'echo "at=$(date -u -d \'+60 minutes\' +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_OUTPUT"',
          ].join("\n"),
        },
        {
          name: null,
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          id: null,
          if: null,
          with: { "fetch-depth": 0, "persist-credentials": false },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
          id: null,
          if: null,
          with: { "node-version": 24, "package-manager-cache": false },
          env: null,
          run: null,
        },
        {
          name: "Tools",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: null,
          run: [
            "npm install -g @anthropic-ai/claude-code@2.1.337",
            "claude --version",
            "marker=$(openssl rand -hex 16)",
            'echo "::stop-commands::$marker"',
            "node .winch/bin/winch.mjs --version",
            'echo "::$marker::"',
          ].join("\n"),
        },
        {
          name: "Install dependencies",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: { WINCH_INSTALL: expression("vars.WINCH_INSTALL") },
          run: [
            'if [ -n "$WINCH_INSTALL" ]; then',
            '  bash -euo pipefail -c "$WINCH_INSTALL"',
            "fi",
          ].join("\n"),
        },
        {
          name: null,
          uses: "actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510",
          id: "app",
          if: null,
          with: {
            "client-id": expression("vars.AUTHOR_APP_CLIENT_ID"),
            "private-key": expression("secrets.AUTHOR_APP_PRIVATE_KEY"),
            "permission-contents": "write",
            "permission-pull-requests": "write",
            "permission-issues": "write",
            "permission-checks": "read",
            "permission-statuses": "read",
            "permission-actions": "read",
          },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          id: null,
          if: null,
          with: {
            token: expression("steps.app.outputs.token"),
            "fetch-depth": 0,
            clean: false,
          },
          env: null,
          run: null,
        },
        {
          name: "Commit identity",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            GH_TOKEN: expression("steps.app.outputs.token"),
            APP_SLUG: expression("steps.app.outputs.app-slug"),
          },
          run: RUNS,
        },
        {
          name: "Default branch",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: null,
          run: RUNS,
        },
        {
          name: "winch check",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: { ANTHROPIC_API_KEY: expression("secrets.ANTHROPIC_API_KEY") },
          run: RUNS,
        },
        {
          name: "winch run",
          uses: null,
          id: "run",
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            FIX_COMMENT: expression("needs.route.outputs.fix-comment"),
            REPUBLISHED: expression("needs.route.outputs.republished"),
            GITHUB_TOKEN: expression("steps.app.outputs.token"),
            ANTHROPIC_API_KEY: expression("secrets.ANTHROPIC_API_KEY"),
            WINCH_TOKEN_EXPIRES_AT: expression("steps.end.outputs.at"),
          },
          run: RUNS,
        },
      ],
      resume: [
        {
          name: null,
          uses: "actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510",
          id: "app",
          if: null,
          with: {
            "client-id": expression("vars.AUTHOR_APP_CLIENT_ID"),
            "private-key": expression("secrets.AUTHOR_APP_PRIVATE_KEY"),
            "permission-contents": "write",
          },
          env: null,
          run: null,
        },
        {
          name: "Dispatch",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            REPO: expression("github.repository"),
            GH_TOKEN: expression("steps.app.outputs.token"),
          },
          run: [
            "code=0",
            "for attempt in 1 2 3; do",
            "  code=0",
            '  gh api "repos/$REPO/dispatches" -f event_type=winch-run -f "client_payload[item]=$ITEM" || code=$?',
            '  if [ "$code" = 0 ] || [ "$attempt" = 3 ]; then break; fi',
            "  sleep 10",
            "done",
            'exit "$code"',
          ].join("\n"),
        },
      ],
      "resume-failed": [
        {
          name: "Needs a person",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            REPO: expression("github.repository"),
            RUN_URL: `${expression("github.server_url")}/${expression("github.repository")}/actions/runs/${expression("github.run_id")}`,
            GH_TOKEN: expression("github.token"),
          },
          run: RUNS,
        },
      ],
      review: [
        {
          name: "Token end",
          uses: null,
          id: "end",
          if: null,
          with: null,
          env: null,
          run: [
            'echo "at=$(date -u -d \'+60 minutes\' +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_OUTPUT"',
          ].join("\n"),
        },
        {
          name: null,
          uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
          id: null,
          if: null,
          with: { "node-version": 24, "package-manager-cache": false },
          env: null,
          run: null,
        },
        {
          name: "Claude Code",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: null,
          run: [
            "npm install -g @anthropic-ai/claude-code@2.1.337",
            "claude --version",
          ].join("\n"),
        },
        {
          name: null,
          uses: "actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510",
          id: "app",
          if: null,
          with: {
            "client-id": expression("vars.AUTHOR_APP_CLIENT_ID"),
            "private-key": expression("secrets.AUTHOR_APP_PRIVATE_KEY"),
            "permission-contents": "write",
            "permission-pull-requests": "write",
            "permission-issues": "write",
            "permission-checks": "read",
            "permission-statuses": "read",
            "permission-actions": "read",
          },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          id: null,
          if: null,
          with: {
            token: expression("steps.app.outputs.token"),
            "fetch-depth": 0,
          },
          env: null,
          run: null,
        },
        {
          name: "Commit identity",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            GH_TOKEN: expression("steps.app.outputs.token"),
            APP_SLUG: expression("steps.app.outputs.app-slug"),
          },
          run: identity,
        },
        {
          name: "Default branch",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: null,
          run: ["git remote set-head origin --auto"].join("\n"),
        },
        {
          name: "winch run",
          uses: null,
          id: "review",
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            GITHUB_TOKEN: expression("steps.app.outputs.token"),
            ANTHROPIC_API_KEY: expression("secrets.ANTHROPIC_API_KEY"),
            WINCH_TOKEN_EXPIRES_AT: expression("steps.end.outputs.at"),
          },
          run: RUNS,
        },
        {
          name: "Review file",
          uses: null,
          id: "file",
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            BEFORE: expression("steps.review.outputs.before"),
          },
          run: RUNS,
        },
        {
          name: null,
          uses: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
          id: null,
          if: null,
          with: {
            name: "review",
            path: `${expression("runner.temp")}/review/`,
            "if-no-files-found": "ignore",
            "retention-days": 1,
          },
          env: null,
          run: null,
        },
      ],
      reproduce: [
        {
          name: null,
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          id: null,
          if: null,
          with: {
            ref: expression("needs.review.outputs.runs-asked"),
            path: "head",
            "fetch-depth": 1,
            "persist-credentials": false,
          },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          id: null,
          if: null,
          with: {
            ref: expression("github.event.repository.default_branch"),
            path: "program",
            "fetch-depth": 1,
            "persist-credentials": false,
            "sparse-checkout": ".winch/bin",
          },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
          id: null,
          if: null,
          with: { "node-version": 24, "package-manager-cache": false },
          env: null,
          run: null,
        },
        {
          name: "Requested runs",
          uses: null,
          id: "reproduce",
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            WINCH_INSTALL: expression("vars.WINCH_INSTALL"),
          },
          run: RUNS,
        },
      ],
      "hand-back": [
        {
          name: null,
          uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
          id: null,
          if: null,
          with: { "node-version": 24, "package-manager-cache": false },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510",
          id: "app",
          if: null,
          with: {
            "client-id": expression("vars.AUTHOR_APP_CLIENT_ID"),
            "private-key": expression("secrets.AUTHOR_APP_PRIVATE_KEY"),
            "permission-contents": "write",
          },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          id: null,
          if: null,
          with: {
            token: expression("steps.app.outputs.token"),
            "fetch-depth": 0,
          },
          env: null,
          run: null,
        },
        {
          name: "Commit identity",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            GH_TOKEN: expression("steps.app.outputs.token"),
            APP_SLUG: expression("steps.app.outputs.app-slug"),
          },
          run: identity,
        },
        {
          name: "Default branch",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: null,
          run: ["git remote set-head origin --auto"].join("\n"),
        },
        {
          name: "winch hand-back",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            RESULT: expression("needs.reproduce.outputs.result"),
            WINCH_REPRODUCE_RESULT: expression("needs.reproduce.result"),
            GITHUB_TOKEN: expression("steps.app.outputs.token"),
          },
          run: RUNS,
        },
        {
          name: "Dispatch",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            REPO: expression("github.repository"),
            GH_TOKEN: expression("steps.app.outputs.token"),
          },
          run: [
            'gh api "repos/$REPO/dispatches" -f event_type=winch-run -f "client_payload[item]=$ITEM"',
          ].join("\n"),
        },
      ],
      publish: [
        {
          name: null,
          uses: "actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510",
          id: "app",
          if: null,
          with: {
            "client-id": expression("vars.REVIEWER_APP_CLIENT_ID"),
            "private-key": expression("secrets.REVIEWER_APP_PRIVATE_KEY"),
            "permission-contents": "read",
            "permission-pull-requests": "write",
          },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          id: null,
          if: null,
          with: {
            ref: expression("github.event.repository.default_branch"),
            token: expression("steps.app.outputs.token"),
            "fetch-depth": 0,
          },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
          id: null,
          if: null,
          with: { "node-version": 24, "package-manager-cache": false },
          env: null,
          run: null,
        },
        {
          name: "Default branch",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: null,
          run: ["git remote set-head origin --auto"].join("\n"),
        },
        {
          name: null,
          uses: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
          id: null,
          if: "needs.review.result == 'success'",
          with: { name: "review", path: `${expression("runner.temp")}/review` },
          env: null,
          run: null,
        },
        {
          name: "winch publish-review",
          uses: null,
          id: "publish",
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            REVIEW_JOB: expression("needs.review.result"),
            RUN_EXIT: expression("needs.run.outputs.exit"),
            GITHUB_TOKEN: expression("steps.app.outputs.token"),
          },
          run: RUNS,
        },
      ],
      continue: [
        {
          name: null,
          uses: "actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510",
          id: "app",
          if: null,
          with: {
            "client-id": expression("vars.AUTHOR_APP_CLIENT_ID"),
            "private-key": expression("secrets.AUTHOR_APP_PRIVATE_KEY"),
            "permission-contents": "write",
          },
          env: null,
          run: null,
        },
        {
          name: "Dispatch",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            REPUBLISHED: expression("needs.publish.outputs.republished"),
            REPO: expression("github.repository"),
            GH_TOKEN: expression("steps.app.outputs.token"),
          },
          run: RUNS,
        },
      ],
      close: [
        {
          name: null,
          uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
          id: null,
          if: null,
          with: { "node-version": 24, "package-manager-cache": false },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510",
          id: "app",
          if: null,
          with: {
            "client-id": expression("vars.AUTHOR_APP_CLIENT_ID"),
            "private-key": expression("secrets.AUTHOR_APP_PRIVATE_KEY"),
            "permission-contents": "write",
            "permission-pull-requests": "write",
            "permission-issues": "write",
            "permission-checks": "read",
            "permission-statuses": "read",
            "permission-actions": "read",
          },
          env: null,
          run: null,
        },
        {
          name: null,
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          id: null,
          if: null,
          with: {
            ref: expression("github.event.repository.default_branch"),
            token: expression("steps.app.outputs.token"),
            "fetch-depth": 0,
          },
          env: null,
          run: null,
        },
        {
          name: "Commit identity",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            GH_TOKEN: expression("steps.app.outputs.token"),
            APP_SLUG: expression("steps.app.outputs.app-slug"),
          },
          run: identity,
        },
        {
          name: "Default branch",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: null,
          run: ["git remote set-head origin --auto"].join("\n"),
        },
        {
          name: "winch close",
          uses: null,
          id: null,
          if: null,
          with: null,
          env: {
            ITEM: expression("needs.route.outputs.item"),
            GITHUB_TOKEN: expression("steps.app.outputs.token"),
          },
          run: [
            "marker=$(openssl rand -hex 16)",
            'echo "::stop-commands::$marker"',
            "code=0",
            "for attempt in 1 2 3 4 5 6 7 8 9; do",
            "  code=0",
            '  node .winch/bin/winch.mjs close "$ITEM" || code=$?',
            '  if [ "$code" != 3 ] || [ "$attempt" = 9 ]; then break; fi',
            "  sleep 300",
            "done",
            'echo "::$marker::"',
            'exit "$code"',
          ].join("\n"),
        },
      ],
    };

    const OUTPUTS: Record<string, Record<string, unknown> | null> = {
      route: {
        item: expression("steps.item.outputs.item"),
        kind: expression("steps.item.outputs.kind"),
        "fix-comment": expression("steps.item.outputs.fix-comment"),
        republished: expression("steps.item.outputs.republished"),
      },
      run: { exit: expression("steps.run.outputs.exit") },
      resume: null,
      "resume-failed": null,
      review: {
        exit: expression("steps.review.outputs.exit"),
        "runs-asked": expression("steps.review.outputs.runs-asked"),
        review: expression("steps.file.outputs.review"),
      },
      reproduce: { result: expression("steps.reproduce.outputs.result") },
      "hand-back": null,
      publish: { republished: expression("steps.publish.outputs.republished") },
      continue: null,
      close: null,
    };

    it("pins every step of every job: name, action, id, if, with:, env, every other key and the text of every block no test runs", () => {
      const actual = Object.fromEntries(
        order.map((name) => [
          name,
          (jobs[name] as Job).steps.map(
            (candidate, index): StepPin => ({
              name: candidate.name ?? null,
              uses: candidate.uses ?? null,
              id: candidate.id ?? null,
              if: candidate.if ?? null,
              with: candidate.with ?? null,
              env: candidate.env ?? null,
              run:
                candidate.run === undefined
                  ? null
                  : PINS[name]?.[index]?.run === RUNS
                    ? RUNS
                    : candidate.run.trim(),
            }),
          ),
        ]),
      );
      assert.deepEqual(actual, PINS);
      // Every other key of every step, so that none changes or appears unseen (round 2, finding 2).
      const compared = ["name", "uses", "id", "if", "with", "env", "run"];
      const others = Object.fromEntries(
        order.flatMap((name) =>
          (jobs[name] as Job).steps.flatMap((candidate, index) => {
            const rest = Object.entries(candidate).filter(
              ([key]) => !compared.includes(key),
            );
            return rest.length === 0
              ? []
              : [[`${name} step ${index}`, Object.fromEntries(rest)]];
          }),
        ),
      );
      assert.deepEqual(others, {
        "reproduce step 3": { "working-directory": "head" },
      });
    });

    it("pins the outputs of every job", () => {
      const actual = Object.fromEntries(
        order.map((name) => [
          name,
          (jobs[name] as Job & { outputs?: Record<string, unknown> }).outputs ??
            null,
        ]),
      );
      assert.deepEqual(actual, OUTPUTS);
    });

    it("names in an expression only steps, jobs and job outputs that exist", () => {
      for (const name of order) {
        const candidate = jobs[name] as Job;
        const body = json(candidate);
        const ids = candidate.steps.flatMap((part) =>
          part.id === undefined ? [] : [part.id],
        );
        for (const [, id] of body.matchAll(/\bsteps\.([\w-]+)\./g)) {
          assert.ok(ids.includes(id ?? ""), `${name}: steps.${id}`);
        }
        const needs = [candidate.needs ?? []].flat();
        for (const [, other, key] of body.matchAll(
          /\bneeds\.([\w-]+)\.(?:outputs\.([\w-]+)|result\b)/g,
        )) {
          assert.ok(needs.includes(other ?? ""), `${name}: needs.${other}`);
          if (key !== undefined) {
            const outputs =
              (jobs[other ?? ""] as Job & { outputs?: Record<string, unknown> })
                .outputs ?? {};
            assert.ok(key in outputs, `${name}: needs.${other}.outputs.${key}`);
          }
        }
      }
    });

    it("reads no Actions cache in any job: what reproduce runs can write the default branch's entries", () => {
      let nodes = 0;
      for (const name of order) {
        for (const part of (jobs[name] as Job).steps) {
          assert.ok(!part.uses?.startsWith("actions/cache"), name);
          assert.equal(part.with?.cache, undefined, name);
          if (part.uses?.startsWith("actions/setup-node@")) {
            nodes += 1;
            assert.equal(part.with?.["package-manager-cache"], false, name);
          }
        }
      }
      assert.equal(nodes, 6);
      assert.doesNotMatch(source, /actions\/cache|cache-dependency-path/);
    });

    it("gives no secret to route, to the installs or to reproduce", () => {
      for (const part of [
        route,
        step(job, "Tools"),
        step(job, "Install dependencies"),
        jobs.reproduce as Job,
        jobs["resume-failed"] as Job,
      ]) {
        assert.doesNotMatch(
          json(part),
          /secrets\.|PRIVATE_KEY|API_KEY|steps\.app\./,
        );
      }
    });

    it("asks close again every five minutes while it exits 3, nine tries at most", () => {
      const script = runOf(jobs.close as Job, "winch close");
      const twice = block(script, { ITEM: "7" }, { exits: [3, 3, 0] });
      assert.equal(twice.run.status, 0, twice.run.stderr);
      assert.equal(twice.args, ".winch/bin/winch.mjs close 7\n".repeat(3));
      assert.equal(twice.slept, "300\n300\n");
      const always = block(script, { ITEM: "7" }, { exit: 3 });
      assert.equal(always.run.status, 3);
      assert.equal(always.args, ".winch/bin/winch.mjs close 7\n".repeat(9));
      assert.equal(always.slept, "300\n".repeat(8));
      const failed = block(script, { ITEM: "7" }, { exits: [1] });
      assert.equal(failed.run.status, 1);
      assert.equal(failed.args, ".winch/bin/winch.mjs close 7\n");
      assert.equal(failed.slept, "");
    });

    it("sends the next run as the dispatch winch-run of the item, from resume and from hand-back", () => {
      for (const name of ["resume", "hand-back"]) {
        const { run, calls } = block(runOf(jobs[name] as Job, "Dispatch"), {
          ITEM: "7",
          REPO: "acme/widgets",
        });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(
          calls,
          "api repos/acme/widgets/dispatches -f event_type=winch-run -f client_payload[item]=7\n",
          name,
        );
      }
    });

    it("tries resume's dispatch three times, ten seconds apart", () => {
      const script = runOf(jobs.resume as Job, "Dispatch");
      const env = { ITEM: "7", REPO: "acme/widgets" };
      const call =
        "api repos/acme/widgets/dispatches -f event_type=winch-run -f client_payload[item]=7\n";
      const first = block(script, env, { ghExits: [0] });
      assert.equal(first.run.status, 0, first.run.stderr);
      assert.equal(first.calls, call);
      assert.equal(first.slept, "");
      const second = block(script, env, { ghExits: [1, 0] });
      assert.equal(second.run.status, 0, second.run.stderr);
      assert.equal(second.calls, call.repeat(2));
      assert.equal(second.slept, "10\n");
      const never = block(script, env, { ghExits: [1, 1, 1] });
      assert.equal(never.run.status, 1);
      assert.equal(never.calls, call.repeat(3));
      assert.equal(never.slept, "10\n10\n");
    });

    it("tells a person when resume did not succeed", () => {
      const failed = jobs["resume-failed"] as Job;
      for (const [result, goes] of [
        ["success", false],
        ["skipped", false],
        ["failure", true],
        ["cancelled", true],
      ] as const) {
        assert.equal(
          evaluate(RESUME_FAILED_IF, { "needs.resume.result": result }),
          goes,
          result,
        );
      }
      assert.equal(failed.concurrency, undefined);
      assert.deepEqual(checkouts(failed), []);
      const script = runOf(failed, "Needs a person");
      const env = {
        ITEM: "7",
        REPO: "acme/widgets",
        RUN_URL: "https://github.example/acme/widgets/actions/runs/99",
      };
      const label =
        "api repos/acme/widgets/issues/7/labels -f labels[]=winch:needs-human\n";
      const comment =
        "api repos/acme/widgets/issues/7/comments -f body=winch: the next start after a stop for the token was not sent: the job resume did not succeed in https://github.example/acme/widgets/actions/runs/99. Nothing goes on by itself: a person looks at that run, then starts the run again.\n";
      const both = block(script, env);
      assert.equal(both.run.status, 0, both.run.stderr);
      assert.equal(both.calls, label + comment);
      // The comment is written even when the label could not be set, and the step still fails.
      const noLabel = block(script, env, { ghExits: [1] });
      assert.equal(noLabel.run.status, 1);
      assert.equal(noLabel.calls, label + comment);
      const noComment = block(script, env, { ghExits: [0, 1] });
      assert.equal(noComment.run.status, 1);
      assert.equal(noComment.calls, label + comment);
    });

    /**
     * Whether each job after `review` runs, from GitHub's rules: a condition without a status function also needs
     * every job it needs to have succeeded; an output of a job that did not set it is empty.
     */
    function follows(
      ended: Record<
        string,
        { result: string; outputs?: Record<string, string> }
      >,
    ) {
      const ran: string[] = [];
      const state = { ...ended };
      for (const name of [
        "resume",
        "reproduce",
        "hand-back",
        "publish",
        "continue",
      ]) {
        const candidate = jobs[name] as Job;
        const needs = [candidate.needs ?? []].flat();
        const context: Record<string, string> = {};
        for (const other of needs) {
          context[`needs.${other}.result`] = state[other]?.result ?? "skipped";
          const outputs =
            (jobs[other] as Job & { outputs?: Record<string, unknown> })
              .outputs ?? {};
          for (const key of Object.keys(outputs)) {
            context[`needs.${other}.outputs.${key}`] =
              state[other]?.outputs?.[key] ?? "";
          }
        }
        const condition = candidate.if ?? "success()";
        const status = /cancelled\(\)|always\(\)|success\(\)|failure\(\)/.test(
          condition,
        );
        const goes =
          evaluate(condition, context) &&
          (status ||
            needs.every(
              (other) => context[`needs.${other}.result`] === "success",
            ));
        state[name] = { result: goes ? "success" : "skipped" };
        if (goes) ran.push(name);
      }
      return ran;
    }

    /** The part of GitHub's expressions these conditions use. */
    function evaluate(
      condition: string,
      context: Record<string, string>,
    ): boolean {
      const text = condition.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
      const tokens =
        text.match(
          /'[^']*'|&&|\|\||==|!=|!|\(|\)|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*/g,
        ) ?? [];
      assert.equal(tokens.join(""), text.replace(/\s+/g, ""), condition);
      let at = 0;
      const truthy = (value: string | boolean) =>
        value !== "" && value !== false;
      const value = (): string | boolean => {
        const token = tokens[at++];
        if (token === "!") return !truthy(value());
        if (token === "(") {
          const inner = or();
          assert.equal(tokens[at++], ")");
          return inner;
        }
        if (token === "cancelled()" || token === "failure()") return false;
        if (token === "success()" || token === "always()") return true;
        if (token?.startsWith("'")) return token.slice(1, -1);
        assert.ok(
          token !== undefined && token in context,
          `no value for ${token}`,
        );
        return context[token] as string;
      };
      const compare = (): string | boolean => {
        const left = value();
        const operator = tokens[at];
        if (operator !== "==" && operator !== "!=") return left;
        at += 1;
        const right = value();
        return operator === "==" ? left === right : left !== right;
      };
      const and = (): string | boolean => {
        let left = compare();
        while (tokens[at] === "&&") {
          at += 1;
          const right = compare();
          left = truthy(left) && truthy(right);
        }
        return left;
      };
      const or = (): string | boolean => {
        let left = and();
        while (tokens[at] === "||") {
          at += 1;
          const right = and();
          left = truthy(left) || truthy(right);
        }
        return left;
      };
      const result = or();
      assert.equal(at, tokens.length, condition);
      return truthy(result);
    }

    const route7 = { result: "success", outputs: { item: "7", kind: "run" } };
    const reviewed = { result: "success", outputs: { exit: "4" } };

    it("publishes no verdict twice: a review job run again after its verdict was published starts one run and publishes nothing", () => {
      // The verdict is published, so winch run --until fix ends before the fix (4), and the review.md is the one the branch held.
      assert.deepEqual(
        follows({
          route: route7,
          run: reviewed,
          review: { result: "success", outputs: { exit: "4", review: "" } },
        }),
        ["resume"],
      );
      // Even a review.md this run rewrote is not published again after exit 4.
      assert.deepEqual(
        follows({
          route: route7,
          run: reviewed,
          review: { result: "success", outputs: { exit: "4", review: "true" } },
        }),
        ["resume"],
      );
      // A run that only waits again, with no review.md of its own: nothing follows.
      assert.deepEqual(
        follows({
          route: route7,
          run: reviewed,
          review: { result: "success", outputs: { exit: "0", review: "" } },
        }),
        [],
      );
    });

    it("decides what follows run and review from their outputs", () => {
      const cases: [
        Record<string, { result: string; outputs?: Record<string, string> }>,
        string[],
      ][] = [
        [
          {
            route: route7,
            run: { result: "success", outputs: { exit: "0" } },
            review: { result: "skipped" },
          },
          [],
        ],
        [
          {
            route: route7,
            run: { result: "success", outputs: { exit: "3" } },
            review: { result: "skipped" },
          },
          ["resume"],
        ],
        [
          {
            route: route7,
            run: { result: "success", outputs: { exit: "5" } },
            review: { result: "skipped" },
          },
          ["publish", "continue"],
        ],
        [
          {
            route: route7,
            run: { result: "failure", outputs: { exit: "1" } },
            review: { result: "skipped" },
          },
          [],
        ],
        [
          {
            route: route7,
            run: reviewed,
            review: {
              result: "success",
              outputs: { exit: "0", review: "true" },
            },
          },
          ["publish", "continue"],
        ],
        [
          {
            route: route7,
            run: reviewed,
            review: { result: "success", outputs: { exit: "3" } },
          },
          ["resume"],
        ],
        [
          {
            route: route7,
            run: reviewed,
            review: {
              result: "success",
              outputs: { exit: "0", "runs-asked": "a".repeat(40) },
            },
          },
          ["reproduce", "hand-back"],
        ],
        [
          {
            route: route7,
            run: reviewed,
            review: {
              result: "success",
              outputs: {
                exit: "0",
                "runs-asked": "a".repeat(40),
                review: "true",
              },
            },
          },
          ["reproduce", "hand-back"],
        ],
        [
          {
            route: route7,
            run: reviewed,
            review: {
              result: "failure",
              outputs: { exit: "1", review: "true" },
            },
          },
          [],
        ],
      ];
      for (const [ended, expected] of cases) {
        assert.deepEqual(follows(ended), expected, json(ended));
      }
    });
  });
});

describe(".github/CODEOWNERS", () => {
  it("exists, assigns nobody and points at the one reserved list", () => {
    const lines = text(".github/CODEOWNERS").split("\n");
    for (const line of lines) {
      assert.ok(line.trim() === "" || line.startsWith("#"), line);
    }
    const body = lines.join("\n");
    assert.match(body, /OWNER_RESERVED/);
    assert.match(body, /\.github\/workflows\/review-guard\.ts/);
    for (const other of ["CODEOWNERS", "docs/CODEOWNERS"]) {
      assert.ok(!existsSync(new URL(other, root)), other);
    }
  });

  it("is owner-reserved, as are the template and the workflows", () => {
    for (const path of [
      ".github/CODEOWNERS",
      "templates/",
      ".github/workflows/",
    ]) {
      assert.ok(OWNER_RESERVED.includes(path), path);
    }
  });
});

describe(".winch/setup.yaml person-merges (#177)", () => {
  /** What the owner keeps for themselves: the reserved list and package.json, for its version. */
  const KEPT = [...OWNER_RESERVED, "package.json"];

  /**
   * The entries of KEPT that a setup with `merge: auto` leaves out of `person-merges`; none
   * while `merge` is not `auto`, because then a person merges anyway.
   */
  function leftOut(setupText: string): string[] {
    const setup = parseYaml(setupText) as {
      merge?: string;
      "person-merges"?: string[];
    };
    if (setup.merge !== "auto") return [];
    const listed = (setup["person-merges"] ?? []).map((entry) =>
      entry.endsWith("/") ? entry.slice(0, -1) : entry,
    );
    return KEPT.filter(
      (entry) =>
        !listed.includes(entry.endsWith("/") ? entry.slice(0, -1) : entry),
    );
  }

  it("lists every owner-reserved path and package.json once merge is auto", () => {
    const setupText = text(".winch/setup.yaml");
    // This repository's own setup comes first, so that its failure names what is left out.
    const own = leftOut(setupText);
    assert.deepEqual(
      own,
      [],
      `merge: auto in .winch/setup.yaml needs person-merges to list ${own.join(", ")}`,
    );
    // The same setup with merge: auto and another list, whatever the file says of the two keys.
    const { "person-merges": _, ...rest } = parseYaml(setupText) as Record<
      string,
      unknown
    >;
    const auto = { ...rest, merge: "auto" };
    const listing = (entries: string[]) =>
      stringifyYaml({ ...auto, "person-merges": entries });
    // No list: every entry is left out, and named.
    assert.deepEqual(leftOut(stringifyYaml(auto)), KEPT);
    assert.ok(leftOut(stringifyYaml(auto)).includes("package.json"));
    assert.ok(leftOut(stringifyYaml(auto)).includes("templates/"));
    // With the complete list nothing is left out; a list that lacks one names exactly it.
    assert.deepEqual(leftOut(listing(KEPT)), []);
    assert.deepEqual(
      leftOut(listing(KEPT.filter((entry) => entry !== "templates/"))),
      ["templates/"],
    );
  });
});
