import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  git,
  makeRepos,
  type Repos,
  templateRoot,
  writeFile,
} from "./helpers/git-repo.ts";

const scratch = mkdtempSync(join(tmpdir(), "winch-git-repo-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const FILES = { "a.txt": "a\n", "dir/b.txt": "b\n" };

function made(files: Record<string, string> = FILES, branch?: string): Repos {
  const r = makeRepos(files, branch);
  repos.push(r);
  return r;
}

/** Commits `path` in the clone and pushes it to origin's main. */
function pushFrom(r: Repos, path: string): void {
  writeFile(join(r.work, path), `${path}\n`);
  git(r.work, "add", path);
  git(r.work, "commit", "--quiet", "-m", path);
  git(r.work, "push", "--quiet", "origin", "main");
}

function subjects(origin: string, branch = "main"): string[] {
  return git(origin, "log", "--format=%s", branch).split("\n");
}

describe("repositories copied from a template", () => {
  // These two tests write to origin; whichever runs second would see the other's commit if the
  // two shared a repository.
  for (const name of ["first", "second"]) {
    it(`starts the ${name} test of a file from an origin nobody else wrote to`, () => {
      const r = made();
      pushFrom(r, `${name}.txt`);
      assert.deepEqual(subjects(r.origin), [`${name}.txt`, "Seed"]);
    });
  }

  it("gives each call directories of its own, and a clone whose origin is its own copy", () => {
    const one = made();
    const two = made();
    assert.notEqual(one.root, two.root);
    assert.equal(git(one.work, "remote", "get-url", "origin"), one.origin);
    assert.equal(git(two.work, "remote", "get-url", "origin"), two.origin);
    const templates = templateRoot();
    assert.ok(templates !== undefined);
    for (const r of [one, two]) {
      assert.ok(!r.origin.startsWith(templates), r.origin);
      assert.ok(!r.work.startsWith(templates), r.work);
    }

    // A push from one clone reaches its own origin and no other.
    pushFrom(one, "pushed.txt");
    git(two.work, "fetch", "--quiet", "origin");
    assert.deepEqual(subjects(one.origin), ["pushed.txt", "Seed"]);
    assert.deepEqual(subjects(two.origin), ["Seed"]);
    assert.deepEqual(subjects(two.work, "origin/main"), ["Seed"]);
    assert.deepEqual(subjects(made().origin), ["Seed"]);
  });

  it("holds the files and the default branch a built repository holds, and a clean clone", () => {
    const r = made({ "x/y.txt": "y\n" }, "trunk");
    assert.equal(git(r.origin, "symbolic-ref", "HEAD"), "refs/heads/trunk");
    assert.equal(git(r.work, "branch", "--show-current"), "trunk");
    assert.equal(git(r.work, "status", "--porcelain"), "");
    assert.equal(git(r.work, "ls-files"), "README\nx/y.txt");
    assert.equal(readFileSync(join(r.work, "x/y.txt"), "utf8"), "y\n");
    assert.equal(readFileSync(join(r.work, "README"), "utf8"), "seed\n");
  });

  it("builds another template for other files or another default branch", () => {
    const a = made({ "one.txt": "1\n" });
    const b = made({ "two.txt": "2\n" });
    const c = made({ "one.txt": "1\n" }, "trunk");
    assert.equal(git(a.work, "ls-files"), "README\none.txt");
    assert.equal(git(b.work, "ls-files"), "README\ntwo.txt");
    assert.equal(git(c.work, "branch", "--show-current"), "trunk");
    // Copies of one template always share the seed commit's id; built repositories shared it only
    // when built in the same second. No test may compare commit ids between two tests' repositories.
    assert.equal(
      git(made({ "one.txt": "1\n" }).origin, "rev-parse", "main"),
      git(a.origin, "rev-parse", "main"),
    );
  });

  it("builds another template for the same path with other contents", () => {
    const one = made({ "same.txt": "one\n" });
    const two = made({ "same.txt": "two\n" });
    assert.equal(readFileSync(join(one.work, "same.txt"), "utf8"), "one\n");
    assert.equal(readFileSync(join(two.work, "same.txt"), "utf8"), "two\n");
    assert.equal(git(two.origin, "show", "main:same.txt"), "two");
  });

  it("builds the next template after a build that failed, and keeps nothing of the failed one", () => {
    made();
    const templates = templateRoot();
    assert.ok(templates !== undefined);
    const before = readdirSync(templates).sort();
    // README is a file of every seed, so nothing can be written beneath it.
    assert.throws(() => makeRepos({ "README/x": "1\n" }));
    assert.deepEqual(readdirSync(templates).sort(), before);
    const after = made({ "after-failure.txt": "a\n" });
    assert.equal(git(after.work, "ls-files"), "README\nafter-failure.txt");
  });
});

/** The URL a test file outside the repository imports a module of it by. */
function moduleUrl(path: string): string {
  return pathToFileURL(join(import.meta.dirname, path)).href;
}

/** Runs a test file of its own, with `extra` in the environment its run starts from. */
function runTestFile(file: string, extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // Set by the runner for the files it starts; a run nested in it must report on its own.
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ["--test", file], {
    cwd: dirname(file),
    env,
    encoding: "utf8",
  });
}

describe("the processes a template's build starts", () => {
  it("leave no git maintenance behind, which would change the template while it is copied", () => {
    const dir = mkdtempSync(join(scratch, "processes-"));
    const trace = join(dir, "trace.json");
    const file = join(dir, "processes.test.ts");
    writeFile(
      file,
      `import { it } from "node:test";
import { makeRepos } from ${JSON.stringify(moduleUrl("helpers/git-repo.ts"))};
it("makes repositories", () => makeRepos({ "a.txt": "a\\n" }).cleanup());
`,
    );
    const run = runTestFile(file, { GIT_TRACE2_EVENT: trace });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const started = readFileSync(trace, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line))
      .filter((event) => event.event === "start")
      .map((event) => event.argv.join(" ") as string);
    // The two commands after which git starts its maintenance, so the trace did record the build.
    for (const command of [/ commit --quiet/, /receive-pack/]) {
      assert.ok(
        started.some((one) => command.test(one)),
        started.join("\n"),
      );
    }
    assert.deepEqual(
      started.filter((one) => one.includes("maintenance run")),
      [],
    );
  });
});

describe("the git settings of whoever runs the suite", () => {
  const IGNORED = "ignored-by-the-user.txt";
  // Signing with a program that always fails: a commit that reads this setting is not made.
  const settings = (excludes: string) =>
    ({
      "core.excludesFile": excludes,
      "commit.gpgsign": "true",
      "gpg.program": "false",
    }) as const;

  /** One way a user's settings reach git, as the environment a run of the suite starts with. */
  const ways: [string, (dir: string) => Record<string, string>][] = [
    [
      "the ignore file in the home directory",
      (dir) => {
        writeFile(join(dir, ".config/git/ignore"), `${IGNORED}\n`);
        return { HOME: dir, XDG_CONFIG_HOME: "" };
      },
    ],
    [
      "the ignore file in XDG_CONFIG_HOME",
      (dir) => {
        writeFile(join(dir, "git/ignore"), `${IGNORED}\n`);
        return { XDG_CONFIG_HOME: dir };
      },
    ],
    [
      "the .gitconfig in the home directory",
      (dir) => {
        const excludes = join(dir, "excludes");
        writeFile(excludes, `${IGNORED}\n`);
        const file = join(dir, ".gitconfig");
        for (const [name, value] of Object.entries(settings(excludes))) {
          git(dir, "config", "--file", file, name, value);
        }
        return { HOME: dir, XDG_CONFIG_HOME: "" };
      },
    ],
    [
      "GIT_CONFIG_COUNT",
      (dir) => {
        const excludes = join(dir, "excludes");
        writeFile(excludes, `${IGNORED}\n`);
        const entries = Object.entries(settings(excludes));
        return Object.fromEntries([
          ["GIT_CONFIG_COUNT", String(entries.length)],
          ...entries.flatMap(([name, value], i) => [
            [`GIT_CONFIG_KEY_${i}`, name],
            [`GIT_CONFIG_VALUE_${i}`, value],
          ]),
        ]);
      },
    ],
  ];

  for (const [way, environment] of ways) {
    it(`do not reach a test's git through ${way}`, () => {
      const dir = mkdtempSync(join(scratch, "settings-"));
      const record = join(dir, "record.json");
      const file = join(dir, "settings.test.ts");
      writeFile(
        file,
        `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { runGit } from ${JSON.stringify(moduleUrl("../src/git.ts"))};
import { git, makeRepos, writeFile } from ${JSON.stringify(moduleUrl("helpers/git-repo.ts"))};
import { standInAgent } from ${JSON.stringify(moduleUrl("helpers/standin-agent.ts"))};
import { envWith } from ${JSON.stringify(moduleUrl("helpers/step-run.ts"))};
const name = ${JSON.stringify(IGNORED)};
it("commits a file the user's settings ignore", () => {
  const r = makeRepos({ [name]: "seed\\n" });
  try {
    const seeded = git(r.work, "ls-files");
    // The same file in a directory, committed by winch's own git with the environment of a step.
    const env = envWith(standInAgent(r.root, { artifact: "none" }).bin);
    writeFile(join(r.work, "step", name), "step\\n");
    const status = runGit(r.work, ["status", "--porcelain"], env);
    const add = runGit(r.work, ["add", "--all"], env);
    const commit = runGit(r.work, ["commit", "--quiet", "-m", "Step"], env);
    const committed = git(r.work, "ls-files");
    writeFileSync(${JSON.stringify(record)}, JSON.stringify({
      seeded, status: status.stdout, add: add.ok, commit: commit.ok, committed,
    }));
  } finally {
    r.cleanup();
  }
});
`,
      );
      const run = runTestFile(
        file,
        environment(mkdtempSync(join(dir, "user-"))),
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), {
        seeded: `README\n${IGNORED}`,
        status: "?? step/",
        add: true,
        commit: true,
        committed: `README\n${IGNORED}\nstep/${IGNORED}`,
      });
    });
  }
});

describe("the environment of the test process", () => {
  // The layout `protocol-never` of check.yml works through process.env: a git that a test starts
  // without the helpers has to meet the configuration the layout names.
  it("keeps the settings the helpers leave out of gitEnv", () => {
    const dir = mkdtempSync(join(scratch, "environment-"));
    const record = join(dir, "record.json");
    const file = join(dir, "environment.test.ts");
    writeFile(
      file,
      `import { writeFileSync } from "node:fs";
import { it } from "node:test";
import { gitEnv } from ${JSON.stringify(moduleUrl("helpers/git-repo.ts"))};
import ${JSON.stringify(moduleUrl("helpers/step-run.ts"))};
it("records both environments", () => {
  const names = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_COUNT"];
  const of = (env) => names.map((name) => env[name] ?? null);
  writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    process: of(process.env), git: of(gitEnv).slice(1),
  }));
});
`,
    );
    const config = join(dir, "gitconfig");
    const run = runTestFile(file, {
      HOME: dir,
      XDG_CONFIG_HOME: dir,
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_COUNT: "0",
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), {
      process: [dir, dir, config, "0"],
      git: [null, devNull, null],
    });
  });
});

describe("the template's life", () => {
  /** Runs a test file of its own that makes repositories and records where its templates lie. */
  function testFile(ending: "pass" | "fail" | "exit"): {
    status: number | null;
    templates: string;
    during: string;
    home: string;
    homeDuring: boolean;
  } {
    const dir = mkdtempSync(join(scratch, "file-"));
    const file = join(dir, "life.test.ts");
    const record = join(dir, "record.json");
    writeFile(
      file,
      `import { existsSync, writeFileSync } from "node:fs";
import { it } from "node:test";
import { makeRepos, templateRoot, testHome } from ${JSON.stringify(moduleUrl("helpers/git-repo.ts"))};
it("makes repositories", () => {
  const r = makeRepos({ "a.txt": "a\\n" });
  makeRepos({ "a.txt": "a\\n" }).cleanup();
  r.cleanup();
  const templates = templateRoot();
  writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    templates,
    during: String(templates !== undefined && existsSync(templates)),
    home: testHome,
    homeDuring: existsSync(testHome),
  }));
  if (${JSON.stringify(ending)} === "fail") throw new Error("this test fails");
  if (${JSON.stringify(ending)} === "exit") process.exit(0);
});
`,
    );
    const run = runTestFile(file);
    const recorded = JSON.parse(readFileSync(record, "utf8"));
    return { status: run.status, ...recorded };
  }

  it("is removed when the test file ends", () => {
    const { status, templates, during, home, homeDuring } = testFile("pass");
    assert.equal(status, 0);
    assert.equal(during, "true");
    assert.equal(existsSync(templates), false, templates);
    assert.equal(homeDuring, true);
    assert.equal(existsSync(home), false, home);
  });

  it("is removed when a test of the file fails", () => {
    const { status, templates, during, home, homeDuring } = testFile("fail");
    assert.equal(status, 1);
    assert.equal(during, "true");
    assert.equal(existsSync(templates), false, templates);
    assert.equal(homeDuring, true);
    assert.equal(existsSync(home), false, home);
  });

  it("is removed when a test of the file calls process.exit()", () => {
    const { templates, during, home, homeDuring } = testFile("exit");
    assert.equal(during, "true");
    assert.equal(existsSync(templates), false, templates);
    assert.equal(homeDuring, true);
    assert.equal(existsSync(home), false, home);
  });
});
