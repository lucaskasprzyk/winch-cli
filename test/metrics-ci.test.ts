import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { run } from "../src/main.ts";
import {
  attemptsOf,
  type JournalRecord,
  publishedRecord,
  readJournal,
} from "../src/metrics.ts";
import {
  appendToBranch,
  BRANCH_JOURNAL,
  itemJournal,
  METRICS_BRANCH,
  randomPause,
  readBranch,
  reasonOf,
  recordMessage,
  TRIES,
} from "../src/metrics-branch.ts";
import { jobSummaryContent, metricsContent } from "../src/metrics-comment.ts";
import { emptyRecord, RECORD_FILE, serializeRecord } from "../src/record.ts";
import { parseSetup, SETUP_PATH } from "../src/setup.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  runAgent,
  STEPS_BEFORE_REVIEW,
  type Turn,
} from "./helpers/run-agent.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import {
  completePlan,
  type StandInBehaviour,
  standInAgent,
} from "./helpers/standin-agent.ts";
import {
  ACTOR,
  BRANCH,
  cloneBranch,
  envWith,
  ITEM_DIR,
  journalLines,
  journalOf,
  seedBranch,
  step,
  takenRequirements,
  trackerWith,
} from "./helpers/step-run.ts";

// The journal of runs on CI (#71). Every remote is a bare repository in a temporary directory.

const scratch = mkdtempSync(join(tmpdir(), "winch-metrics-ci-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const REF = `refs/heads/${METRICS_BRANCH}`;
const REAL_GIT = execFileSync("/bin/sh", ["-c", "command -v git"], {
  encoding: "utf8",
}).trim();
const CI = { CI: "true", ANTHROPIC_API_KEY: "an-invented-key" };
/** winch's push of the branch, and its first look at it, as a shell pattern over git's arguments. */
const ITS_PUSH = `*" push "*":${REF} "*`;
const ITS_LOOK = `*" ls-remote origin ${REF} "*`;

function reposWith(setup = ""): Repos {
  const r = makeRepos({
    [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: ["true"]\nlimits: { rounds: 3, fix-attempts: 2 }\n${setup}`,
  });
  repos.push(r);
  return r;
}

function clone(r: Repos): string {
  const dir = mkdtempSync(join(r.root, "clone-"));
  git(r.root, "clone", "--quiet", r.origin, dir);
  return dir;
}

/** A directory whose `git` runs `script` before the real one when its arguments match `pattern`. */
function gitThat(pattern: string, script: string): string {
  const bin = mkdtempSync(join(scratch, "git-"));
  const path = join(bin, "git");
  writeFile(
    path,
    `#!/bin/sh\nreal='${REAL_GIT}'\ncase " $* " in\n  ${pattern})\n${script}\n  ;;\nesac\nexec "$real" "$@"\n`,
  );
  chmodSync(path, 0o755);
  return bin;
}

function envAfter(bin: string): NodeJS.ProcessEnv {
  return { ...gitEnv, PATH: [bin, process.env.PATH ?? ""].join(delimiter) };
}

/** Makes origin refuse every push that names the metrics branch; returns what takes it back. */
function refuseBranch(r: Repos): () => void {
  const hook = join(r.origin, "hooks", "pre-receive");
  writeFile(
    hook,
    `#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = "${REF}" ]; then echo "this branch is refused on purpose" >&2; exit 1; fi\ndone\n`,
  );
  chmodSync(hook, 0o755);
  return () => rmSync(hook);
}

function startOf(
  attemptId: string,
  more: Record<string, unknown> = {},
): JournalRecord {
  return {
    v: 1,
    kind: "start",
    attemptId,
    item: "1",
    step: "plan",
    phase: null,
    commit: "a".repeat(40),
    skillVersion: "winch-plan@sha256:0123456789ab",
    setupVersion: "b".repeat(40),
    profile: "opus-api",
    model: "claude-opus-5-5",
    effort: "high",
    place: "ci",
    round: null,
    startedAt: "2026-12-01T10:00:00.000Z",
    ...more,
  } as JournalRecord;
}

function endOf(
  attemptId: string,
  more: Record<string, unknown> = {},
): JournalRecord {
  return {
    v: 1,
    kind: "end",
    attemptId,
    item: "1",
    endedAt: "2026-12-01T10:05:00.000Z",
    tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
    costUsd: 0.5,
    costSource: "reported",
    outcome: "completed",
    failureCause: null,
    ...more,
  } as JournalRecord;
}

function onBranch(r: Repos): string {
  return execFileSync("git", ["show", `${REF}:${BRANCH_JOURNAL}`], {
    cwd: r.origin,
    env: gitEnv,
    encoding: "utf8",
  });
}

/** `start a1`, `end a1`, … in the order of the branch. */
function held(r: Repos): string[] {
  return onBranch(r)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { kind, attemptId } = JSON.parse(line);
      return `${kind} ${attemptId}`;
    });
}

function hasBranch(r: Repos): boolean {
  return git(r.origin, "for-each-ref", REF) !== "";
}

function subjects(r: Repos): string[] {
  return git(r.origin, "log", "--reverse", "--format=%s", REF).split("\n");
}

/** Puts a commit with these files on the branch on origin, as anybody with a push could. */
function putOnBranch(r: Repos, fill: (dir: string) => void): void {
  const dir = mkdtempSync(join(r.root, "by-hand-"));
  git(dir, "init", "--quiet");
  fill(dir);
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "-m", "By hand");
  git(dir, "push", "--quiet", r.origin, `HEAD:${REF}`);
}

const noPause = async () => {};

describe("the journal's branch: an append (#71)", () => {
  it("creates the branch with the first record and appends each further one in a commit of its own, from two clones", async () => {
    const r = reposWith();
    const other = clone(r);
    assert.deepEqual(
      await appendToBranch(r.work, [startOf("a1"), endOf("a1")], gitEnv),
      [],
    );
    assert.deepEqual(await appendToBranch(other, [startOf("b1")], gitEnv), []);
    assert.deepEqual(held(r), ["start a1", "end a1", "start b1"]);
    assert.deepEqual(subjects(r), [
      "Record the start of attempt a1 [skip ci]",
      "Record the end of attempt a1 [skip ci]",
      "Record the start of attempt b1 [skip ci]",
    ]);
    assert.equal(
      onBranch(r),
      `${[startOf("a1"), endOf("a1"), startOf("b1")].map((record) => JSON.stringify(record)).join("\n")}\n`,
    );
    // Nothing of the repository's own history, so no workflow file of it either.
    assert.equal(git(r.origin, "ls-tree", "--name-only", REF), BRANCH_JOURNAL);
  });

  it("marks each commit for CI to skip (condition 8)", () => {
    assert.equal(
      recordMessage(startOf("a1")),
      "Record the start of attempt a1 [skip ci]",
    );
    assert.equal(
      recordMessage(endOf("a1")),
      "Record the end of attempt a1 [skip ci]",
    );
  });

  it("leaves the working tree, the index, the checked-out branch and the branches of the clone as they are", async () => {
    const r = reposWith();
    writeFile(join(r.work, "staged"), "staged\n");
    git(r.work, "add", "staged");
    writeFile(join(r.work, "README"), "changed\n");
    const state = () => [
      git(r.work, "status", "--porcelain=v1"),
      git(r.work, "symbolic-ref", "HEAD"),
      git(r.work, "for-each-ref", "refs/heads"),
      git(r.work, "diff", "--cached"),
      readFileSync(join(r.work, "README"), "utf8"),
      existsSync(join(r.work, BRANCH_JOURNAL)),
    ];
    const before = state();
    assert.deepEqual(await appendToBranch(r.work, [startOf("a1")], gitEnv), []);
    assert.deepEqual(await appendToBranch(r.work, [endOf("a1")], gitEnv), []);
    assert.deepEqual(state(), before);
  });

  it("appends from a clone of depth 1, as the workflow makes it, and leaves only the branch's remote-tracking ref (finding 5 of round 1)", async () => {
    const r = reposWith();
    await appendToBranch(r.work, [startOf("a1")], gitEnv);
    await appendToBranch(r.work, [endOf("a1")], gitEnv);
    writeFile(join(r.work, "second"), "a second commit on main\n");
    git(r.work, "add", "second");
    git(r.work, "commit", "--quiet", "-m", "Second");
    git(r.work, "push", "--quiet", "origin", "main");
    const dir = join(r.root, "shallow");
    git(r.root, "clone", "--quiet", "--depth", "1", `file://${r.origin}`, dir);
    const shallow = join(dir, ".git", "shallow");
    const before = readFileSync(shallow);
    const refs = () =>
      git(
        dir,
        "for-each-ref",
        "--format=%(refname)",
        "refs/remotes",
        "refs/heads",
      )
        .split("\n")
        .filter((line) => line !== "");
    const known = refs();
    const status = git(dir, "status", "--porcelain=v1");
    assert.deepEqual(await appendToBranch(dir, [startOf("b1")], gitEnv), []);
    assert.deepEqual(held(r), ["start a1", "end a1", "start b1"]);
    assert.deepEqual(readFileSync(shallow), before);
    assert.deepEqual(
      refs().filter((ref) => !known.includes(ref)),
      [`refs/remotes/origin/${METRICS_BRANCH}`],
    );
    assert.deepEqual(
      known.filter((ref) => !refs().includes(ref)),
      [],
    );
    assert.equal(git(dir, "status", "--porcelain=v1"), status);
  });

  for (const [what, seeded] of [
    ["moves", true],
    ["is created", false],
  ] as const) {
    it(`lands both records, each once, when the branch ${what} between the fetch and the push`, async () => {
      const r = reposWith();
      const other = clone(r);
      if (seeded) await appendToBranch(other, [startOf("s1")], gitEnv);
      const was = seeded ? git(r.origin, "rev-parse", REF) : null;
      // The other clone's append, made now and taken back, comes again right before the push.
      assert.deepEqual(
        await appendToBranch(other, [startOf("b1")], gitEnv),
        [],
      );
      const theirs = git(r.origin, "rev-parse", REF);
      git(r.origin, "update-ref", ...(was === null ? ["-d", REF] : [REF, was]));
      const log = join(mkdtempSync(join(scratch, "log-")), "pushes");
      const bin = gitThat(
        ITS_PUSH,
        `[ -e '${log}' ] || "$real" -C '${r.origin}' update-ref ${REF} ${theirs}\necho push >> '${log}'`,
      );
      const pauses: number[] = [];
      const left = await appendToBranch(
        r.work,
        [startOf("a1")],
        envAfter(bin),
        {
          pause: async (attempt) => {
            pauses.push(attempt);
          },
        },
      );
      assert.deepEqual(left, []);
      assert.deepEqual(held(r), [
        ...(seeded ? ["start s1"] : []),
        "start b1",
        "start a1",
      ]);
      assert.equal(readFileSync(log, "utf8"), "push\npush\n");
      assert.deepEqual(pauses, [2]);
    });
  }

  it(`stops after ${TRIES} pushes when the branch moves each time, and names the record`, async () => {
    const r = reposWith();
    await appendToBranch(r.work, [startOf("s1")], gitEnv);
    const log = join(mkdtempSync(join(scratch, "log-")), "pushes");
    const bin = gitThat(
      ITS_PUSH,
      `echo push >> '${log}'
at=$("$real" -C '${r.origin}' rev-parse ${REF})
next=$("$real" -C '${r.origin}' commit-tree "$at^{tree}" -p "$at" -m moved)
"$real" -C '${r.origin}' update-ref ${REF} "$next"`,
    );
    const pauses: number[] = [];
    const left = await appendToBranch(r.work, [startOf("a1")], envAfter(bin), {
      pause: async (attempt) => {
        pauses.push(attempt);
      },
    });
    assert.deepEqual(
      left.map(({ record }) => [record.kind, record.attemptId]),
      [["start", "a1"]],
    );
    assert.match(left[0]?.why ?? "", /\(pushed 5 times\)$/);
    assert.equal(readFileSync(log, "utf8"), "push\n".repeat(TRIES));
    assert.deepEqual(pauses, [2, 3, 4, 5, 6]);
    assert.deepEqual(held(r), ["start s1"]);
  });

  it("pushes once more, after a pause, when a refused push left the branch where it was, then gives origin's reason", async () => {
    const r = reposWith();
    refuseBranch(r);
    const log = join(mkdtempSync(join(scratch, "log-")), "pushes");
    const bin = gitThat(ITS_PUSH, `echo push >> '${log}'`);
    const pauses: number[] = [];
    const left = await appendToBranch(r.work, [startOf("a1")], envAfter(bin), {
      pause: async (attempt) => {
        pauses.push(attempt);
      },
    });
    assert.equal(left.length, 1);
    assert.match(
      left[0]?.why ?? "",
      /this branch is refused on purpose.* \(pushed 2 times\)$/,
    );
    assert.doesNotMatch(left[0]?.why ?? "", /\n/);
    assert.equal(readFileSync(log, "utf8"), "push\npush\n");
    assert.deepEqual(pauses, [2, 3]);
    assert.equal(hasBranch(r), false);
  });

  it("counts a record once when the push arrived and git still returned an error (condition 2)", async () => {
    const r = reposWith();
    const bin = gitThat(
      ITS_PUSH,
      `"$real" "$@"\necho "the connection was lost on purpose" >&2\nexit 1`,
    );
    assert.deepEqual(
      await appendToBranch(r.work, [startOf("a1")], envAfter(bin), {
        pause: noPause,
      }),
      [],
    );
    assert.deepEqual(held(r), ["start a1"]);
    assert.equal(subjects(r).length, 1);
  });

  it("does not append a record the branch holds, nor one given twice", async () => {
    const r = reposWith();
    await appendToBranch(r.work, [startOf("a1")], gitEnv);
    const tip = git(r.origin, "rev-parse", REF);
    assert.deepEqual(await appendToBranch(r.work, [startOf("a1")], gitEnv), []);
    assert.equal(git(r.origin, "rev-parse", REF), tip);
    await appendToBranch(r.work, [endOf("a1"), endOf("a1")], gitEnv);
    assert.deepEqual(held(r), ["start a1", "end a1"]);
  });

  it("keeps the first record on a conflict, the time included, names it, and appends the others of the same call (condition 3)", async () => {
    const r = reposWith();
    await appendToBranch(r.work, [startOf("a1"), startOf("a2")], gitEnv);
    const left = await appendToBranch(
      r.work,
      [
        startOf("a1", { model: "another-model" }),
        startOf("a2", { startedAt: "2026-12-01T11:00:00.000Z" }),
        endOf("a1"),
      ],
      gitEnv,
    );
    assert.deepEqual(
      left.map(({ record, why }) => [record.attemptId, why]),
      ["a1", "a2"].map((id) => [
        id,
        "the branch already holds another start of that attempt, which stays",
      ]),
    );
    assert.deepEqual(held(r), ["start a1", "start a2", "end a1"]);
    assert.doesNotMatch(onBranch(r), /another-model|T11:00/);
  });

  it("publishes and compares only the fields that go to the branch (condition 3)", async () => {
    const r = reposWith();
    const extra = { note: "only on this machine" };
    const end = endOf("a1", {
      ...extra,
      tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, ...extra },
    });
    assert.deepEqual(
      await appendToBranch(r.work, [startOf("a1", extra), end], gitEnv),
      [],
    );
    assert.doesNotMatch(onBranch(r), /note|only on this machine/);
    assert.deepEqual(
      await appendToBranch(
        r.work,
        [startOf("a1", { note: "another" }), end],
        gitEnv,
      ),
      [],
    );
    assert.equal(subjects(r).length, 2);
  });

  it("changes no line that is there, ends a last line without its end, and keeps the other files (condition 4)", async () => {
    const r = reposWith();
    const there = `{"v":1,"kind":"start","attemptId":"cut\n\n${JSON.stringify({ ...startOf("n1"), v: 2 })}\n${JSON.stringify(endOf("a0"))}`;
    putOnBranch(r, (dir) => {
      writeFile(join(dir, BRANCH_JOURNAL), there);
      writeFile(join(dir, "README.md"), "why this branch is here\n");
      writeFile(join(dir, "old", BRANCH_JOURNAL), "an older one\n");
      writeFile(join(dir, "né.txt"), "a name beyond ASCII\n");
    });
    const files = () =>
      git(r.origin, "ls-tree", "-r", REF)
        .split("\n")
        .filter((line) => !line.endsWith(`\t${BRANCH_JOURNAL}`));
    const before = files();
    assert.equal(before.length, 3);
    assert.deepEqual(
      await appendToBranch(r.work, [startOf("a1"), endOf("a1")], gitEnv),
      [],
    );
    assert.equal(
      onBranch(r),
      `${there}\n${JSON.stringify(startOf("a1"))}\n${JSON.stringify(endOf("a1"))}\n`,
    );
    assert.deepEqual(files(), before);
  });

  it("writes nothing when the journal on the branch is not a regular file", async () => {
    const r = reposWith();
    putOnBranch(r, (dir) =>
      symlinkSync("elsewhere", join(dir, BRANCH_JOURNAL)),
    );
    const tip = git(r.origin, "rev-parse", REF);
    const left = await appendToBranch(r.work, [startOf("a1")], gitEnv);
    assert.deepEqual(
      left.map(({ why }) => why),
      ["journal.jsonl on winch-metrics is not a regular file"],
    );
    assert.equal(git(r.origin, "rev-parse", REF), tip);
  });

  it("hands git no token of winch's environment, and takes a credential out of git's words", async () => {
    const r = reposWith();
    const seen = join(mkdtempSync(join(scratch, "env-")), "env");
    const bin = gitThat("*", `env >> '${seen}'`);
    const env = {
      ...envAfter(bin),
      GITHUB_TOKEN: "an-invented-github-token",
      GH_TOKEN: "another-invented-token",
    };
    assert.deepEqual(await appendToBranch(r.work, [startOf("a1")], env), []);
    assert.match(readFileSync(seen, "utf8"), /^PATH=/m);
    assert.doesNotMatch(readFileSync(seen, "utf8"), /invented/);
    assert.equal(
      reasonOf(
        "remote: no\nhint: try again\nfatal: unable to access 'https://user:an-invented-secret@host.example/x.git/'\n",
      ),
      "remote: no fatal: unable to access 'https://host.example/x.git/'",
    );
  });
});

describe("the journal's branch: the limit of time (condition 5)", () => {
  /** A git that hangs at `pattern`, with a process of its own that would outlive it. */
  function hanging(pattern: string): { bin: string; alive: () => boolean } {
    const pid = join(mkdtempSync(join(scratch, "hang-")), "pid");
    const bin = gitThat(pattern, `sleep 60 &\necho $! > '${pid}'\nwait`);
    const alive = () => {
      try {
        process.kill(Number(readFileSync(pid, "utf8")), 0);
        return true;
      } catch {
        return false;
      }
    };
    return { bin, alive };
  }

  async function within<T>(work: () => Promise<T>): Promise<T> {
    const started = Date.now();
    const result = await work();
    const took = Date.now() - started;
    assert.ok(took < 30_000, `it took ${took} ms`);
    return result;
  }

  async function gone(alive: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && alive(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(alive(), false, "what git started is still there");
  }

  for (const [what, pattern] of [
    ["the first look at the branch", ITS_LOOK],
    ["the push", ITS_PUSH],
  ] as const) {
    it(`ends an append whose git hangs at ${what}, with what git started, and names the records`, async () => {
      const r = reposWith();
      const { bin, alive } = hanging(pattern);
      const left = await within(() =>
        appendToBranch(r.work, [startOf("a1")], envAfter(bin), {
          limitMs: 3000,
        }),
      );
      assert.deepEqual(
        left.map(({ record }) => record.attemptId),
        ["a1"],
      );
      assert.match(
        left[0]?.why ?? "",
        /^git (?:ls-remote|push) was stopped, because the whole took longer than 3 seconds$/,
      );
      await gone(alive);
    });
  }

  it("ends a read whose git hangs", async () => {
    const r = reposWith();
    const { bin, alive } = hanging(ITS_LOOK);
    await within(() =>
      assert.rejects(
        readBranch(r.work, envAfter(bin), { limitMs: 500 }),
        /^Error: git ls-remote was stopped, because the whole took longer than 0\.5 seconds$/,
      ),
    );
    await gone(alive);
  });

  it("does not wait past the limit between two tries", async () => {
    const r = reposWith();
    let paused = false;
    let ended = false;
    refuseBranch(r);
    const left = await within(() =>
      appendToBranch(r.work, [startOf("a1")], gitEnv, {
        limitMs: 10_000,
        pause: async (_, signal) => {
          paused = true;
          signal.addEventListener("abort", () => {
            ended = true;
          });
          await sleep(40_000, undefined, { signal }).catch(() => {});
        },
      }),
    );
    assert.match(left[0]?.why ?? "", /was stopped, because the whole took/);
    assert.equal(paused, true, "no pause was made");
    assert.equal(ended, true, "the pause was not ended at the limit");
  });

  it("waits (n - 1) times 250 to 1000 ms before try n by default, and stops waiting when told (findings 2 and 3 of round 1)", async () => {
    for (const [attempt, least, most] of [
      [2, 250, 1000],
      [3, 500, 2000],
    ] as const) {
      const started = performance.now();
      await randomPause(attempt, new AbortController().signal);
      const took = performance.now() - started;
      assert.ok(
        took >= least - 5 && took < most + 500,
        `try ${attempt} waited ${took} ms`,
      );
    }
    const stop = new AbortController();
    const started = performance.now();
    const pause = randomPause(6, stop.signal);
    stop.abort();
    await pause;
    const took = performance.now() - started;
    assert.ok(took < 200, `the pause went on for ${took} ms`);
  });
});

describe("the journal's branch: what is read (#71)", () => {
  it("reads no record and no unreadable line where there is no branch", async () => {
    const r = reposWith();
    const none = { records: [], unreadable: 0 };
    assert.deepEqual(await readBranch(r.work, gitEnv), none);
    // git ls-remote lists this one too when it is asked for the branch.
    git(r.work, "push", "--quiet", "origin", `HEAD:refs/heads/x/${REF}`);
    assert.deepEqual(await readBranch(r.work, gitEnv), none);
  });

  it("takes a record only with every field of its type, and counts the other lines", async () => {
    const r = reposWith();
    const { item: _, ...beforeItem } = endOf("g3") as unknown as Record<
      string,
      unknown
    >;
    const good = [
      startOf("g1"),
      endOf("g1"),
      startOf("g2", { round: 2, place: "local", step: null }),
      endOf("g2", { tokens: null, costUsd: null, costSource: "unknown" }),
      beforeItem,
    ];
    const bad = [
      "not a record",
      "[]",
      startOf("b", { v: 2 }),
      startOf("b", { kind: "middle" }),
      startOf(""),
      startOf("b", { item: 1 }),
      startOf("b", { step: 1 }),
      startOf("b", { model: ["x"] }),
      startOf("b", { place: "moon" }),
      startOf("b", { round: -1 }),
      startOf("b", { startedAt: "soon" }),
      endOf("b", { endedAt: null }),
      endOf("b", { tokens: 3 }),
      endOf("b", {
        tokens: { input: "1", output: 1, cacheRead: 1, cacheWrite: 1 },
      }),
      endOf("b", { costUsd: "0.5" }),
      endOf("b", { costUsd: -1 }),
      endOf("b", { costSource: "guessed" }),
      endOf("b", { outcome: "won" }),
      endOf("b", { failureCause: 7 }),
    ];
    putOnBranch(r, (dir) =>
      writeFile(
        join(dir, BRANCH_JOURNAL),
        `${[...good, ...bad].map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n\n")}\n`,
      ),
    );
    const { records, unreadable } = await readBranch(r.work, gitEnv);
    assert.deepEqual(records, good);
    assert.equal(unreadable, bad.length);
  });
});

/** What every job of one item meets: the tracker and the host. */
interface Item {
  host: MemoryHost;
  tracker: ReturnType<typeof trackerWith>;
}

/** The item's branch with a record that names an open pull request, and the host that holds it. */
async function withPull(r: Repos): Promise<Item> {
  const host = new MemoryHost();
  const pull = await host.openPullRequest({
    branch: BRANCH,
    base: "main",
    title: "Add a greeting",
    body: { title: "Add a greeting", fields: [], sections: [] },
  });
  seedBranch(r, {
    [`${ITEM_DIR}/requirements.md`]: takenRequirements(),
    [`${ITEM_DIR}/${RECORD_FILE}`]: serializeRecord({
      ...emptyRecord("1"),
      pullRequest: {
        id: pull.id,
        url: pull.url,
        metricsComment: null,
        openedEvent: null,
        reviewComments: [],
      },
    }),
  });
  return { host, tracker: trackerWith() };
}

let plans = 0;
/** One attempt of `plan` in this clone, with a plan no attempt wrote before. */
async function plan(
  work: string,
  item: Item,
  env: Record<string, string> = CI,
  behaviour: Partial<StandInBehaviour> = {},
  bin: string | null = null,
) {
  plans += 1;
  const agent = standInAgent(scratch, {
    artifact: "write",
    plan: completePlan(`# Plan ${plans}`),
    ...behaviour,
  });
  return step(
    work,
    envWith(agent.bin, {
      ...(bin === null
        ? {}
        : {
            PATH: [bin, agent.bin, process.env.PATH ?? ""].join(delimiter),
          }),
      ...env,
    }),
    () => item.tracker,
    undefined,
    () => item.host,
  );
}

function metricsBody(host: MemoryHost): string {
  const bodies = (host.pulls[0]?.comments ?? [])
    .map(({ body }) => body)
    .filter((body) => body.startsWith("### Metrics for"));
  assert.equal(bodies.length, 1);
  return bodies[0] ?? "";
}

function attemptIds(work: string): string[] {
  return readJournal(journalOf(work)).map(({ attemptId }) => attemptId);
}

function summaryFile(): string {
  return join(mkdtempSync(join(scratch, "summary-")), "summary.md");
}

describe("winch step on CI: the branch, the comment and the summary (#71)", () => {
  it("brings the attempts of two clones to the branch, and the metrics comment of the item counts both", async () => {
    const r = reposWith();
    const item = await withPull(r);
    const one = await plan(r.work, item);
    assert.equal(one.code, 0, one.stderr);
    assert.equal(one.stderr, "");
    assert.match(metricsBody(item.host), /^- \*\*Attempts:\*\* 1$/m);

    const other = cloneBranch(r);
    const two = await plan(other, item);
    assert.equal(two.code, 0, two.stderr);
    const [first] = attemptIds(r.work);
    const [second] = attemptIds(other);
    assert.deepEqual(held(r), [
      `start ${first}`,
      `end ${first}`,
      `start ${second}`,
      `end ${second}`,
    ]);
    const body = metricsBody(item.host);
    assert.match(body, /^- \*\*Attempts:\*\* 2$/m);
    assert.match(body, /^- \*\*Cost:\*\* <span>\$<\/span>0\.02$/m);
    for (const id of [first, second]) {
      assert.ok(body.includes(`| ${id} |`), `${id} has no row`);
    }
    assert.doesNotMatch(body, /Recorded here|this machine|Item's record/);
  });

  it("puts the start on the branch before the agent runs", async () => {
    const r = reposWith();
    const item = await withPull(r);
    const seen = join(mkdtempSync(join(scratch, "seen-")), "seen");
    const agent = standInAgent(scratch, { artifact: "write" });
    const real = join(agent.bin, "claude");
    const wrapped = join(agent.bin, "claude-real");
    execFileSync("mv", [real, wrapped]);
    writeFile(
      real,
      `#!/bin/sh\n'${REAL_GIT}' -C '${r.origin}' show ${REF}:${BRANCH_JOURNAL} > '${seen}'\nexec '${wrapped}' "$@"\n`,
    );
    chmodSync(real, 0o755);
    const result = await step(
      r.work,
      envWith(agent.bin, CI),
      () => item.tracker,
      undefined,
      () => item.host,
    );
    assert.equal(result.code, 0, result.stderr);
    const lines = readFileSync(seen, "utf8").trim().split("\n");
    assert.deepEqual(
      lines.map((line) => JSON.parse(line).kind),
      ["start"],
    );
  });

  it("says in the comment which attempts have no end and which no start, and which lines it could not read", async () => {
    const r = reposWith();
    const item = await withPull(r);
    const other = clone(r);
    await appendToBranch(
      other,
      [
        startOf("no-end"),
        endOf("no-start"),
        startOf("elsewhere", { item: "2" }),
      ],
      gitEnv,
    );
    const at = mkdtempSync(join(r.root, "more-"));
    git(r.root, "clone", "--quiet", "--branch", METRICS_BRANCH, r.origin, at);
    writeFile(
      join(at, BRANCH_JOURNAL),
      `${readFileSync(join(at, BRANCH_JOURNAL), "utf8")}not a record\n`,
    );
    git(at, "commit", "--quiet", "-am", "By hand");
    git(at, "push", "--quiet", "origin", METRICS_BRANCH);

    const result = await plan(r.work, item);
    assert.equal(result.code, 0, result.stderr);
    const body = metricsBody(item.host);
    assert.match(
      body,
      /^- \*\*Attempts:\*\* 3, 1 without an end record, 1 with the start record missing$/m,
    );
    assert.match(body, /^\| no-end \|.*\| without an end record \|$/m);
    assert.match(body, /^\| no-start \|.*\| start record missing \|/m);
    assert.doesNotMatch(body, /elsewhere|interrupted/);
    assert.match(
      body,
      /^- \*\*Not read:\*\* 1 line of the journal could not be read and is not counted\.$/m,
    );
    // no-start ended and the record does not count it.
    assert.match(
      body,
      /^- \*\*Item's record:\*\* The execution record counts 1 ended attempt and the cost <span>\$<\/span>0\.01; the numbers here count the 2 ended in the journal\./m,
    );
  });

  it("publishes the fields docs/architecture.md lists and no other, also for a failed attempt", async () => {
    const r = reposWith();
    const item = await withPull(r);
    const result = await plan(r.work, item, CI, {
      exitCode: 7,
      stderr: `an error text with ${r.work} in it`,
    });
    assert.equal(result.code, 1);
    const [start, end] = onBranch(r)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(Object.keys(start), [
      "v",
      "kind",
      "attemptId",
      "item",
      "step",
      "phase",
      "commit",
      "skillVersion",
      "setupVersion",
      "profile",
      "model",
      "effort",
      "place",
      "round",
      "startedAt",
    ]);
    assert.deepEqual(Object.keys(end), [
      "v",
      "kind",
      "attemptId",
      "item",
      "endedAt",
      "tokens",
      "costUsd",
      "costSource",
      "outcome",
      "failureCause",
    ]);
    assert.equal(end.failureCause, "agent-exit");
    assert.ok(!onBranch(r).includes(r.root));
    assert.doesNotMatch(onBranch(r), /error text|Add a greeting/);
  });

  it("keeps the local journal and touches no branch outside CI, and on CI with metrics.ci: file", async () => {
    for (const [setup, env] of [
      ["", {}],
      ["metrics: { ci: file }\n", CI],
    ] as const) {
      const r = reposWith(setup);
      const item = await withPull(r);
      const log = join(mkdtempSync(join(scratch, "log-")), "git");
      const bin = gitThat("*winch-metrics*", `echo "$*" >> '${log}'`);
      const result = await plan(r.work, item, env, {}, bin);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.deepEqual(
        journalLines(r.work).map(({ kind }) => kind),
        ["start", "end"],
      );
      assert.equal(hasBranch(r), false);
      assert.equal(existsSync(log), false, "git was asked about the branch");
      assert.match(metricsBody(item.host), /^- \*\*Attempts:\*\* 1$/m);
    }
  });

  it("says in the summary that it counts this job only where the setup keeps the journal in the clone", async () => {
    const r = reposWith("metrics: { ci: file }\n");
    const item = await withPull(r);
    const file = summaryFile();
    const result = await plan(r.work, item, {
      ...CI,
      GITHUB_STEP_SUMMARY: file,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    const text = readFileSync(file, "utf8");
    assert.match(text, /^### Metrics for 1\\: this job only$/m);
    assert.match(text, /^- \*\*Not the item's totals:\*\*/m);
  });

  it("takes no attempt made outside CI to the branch, and the comment gives the record's count beside its own", async () => {
    const r = reposWith();
    const item = await withPull(r);
    assert.equal((await plan(r.work, item, {})).code, 0);
    const result = await plan(r.work, item);
    assert.equal(result.code, 0, result.stderr);
    const [, onCi] = attemptIds(r.work);
    assert.deepEqual(held(r), [`start ${onCi}`, `end ${onCi}`]);
    const body = metricsBody(item.host);
    assert.match(body, /^- \*\*Attempts:\*\* 1$/m);
    assert.match(
      body,
      /^- \*\*Item's record:\*\* The execution record counts 2 ended attempts/m,
    );
  });

  it("never fails the step for a refused push, says each record once, counts the attempt all the same, and brings it along later", async () => {
    const r = reposWith();
    const item = await withPull(r);
    const allow = refuseBranch(r);
    const one = await plan(r.work, item);
    assert.equal(one.code, 0, one.stderr);
    const [first] = attemptIds(r.work);
    const said = (kind: string, text: string) =>
      [
        ...text.matchAll(
          new RegExp(
            `^winch step: the ${kind} of attempt ${first} is not known to be on the branch winch-metrics: .*refused on purpose.*; it is in this clone's journal$`,
            "gm",
          ),
        ),
      ].length;
    // The start is tried again with the end.
    assert.deepEqual(
      [said("start", one.stderr), said("end", one.stderr)],
      [2, 1],
    );
    assert.equal(hasBranch(r), false);
    assert.match(metricsBody(item.host), /^- \*\*Attempts:\*\* 1$/m);
    allow();

    const two = await plan(r.work, item);
    assert.equal(two.code, 0, two.stderr);
    assert.equal(two.stderr, "");
    const [, second] = attemptIds(r.work);
    assert.deepEqual(held(r), [
      `start ${first}`,
      `end ${first}`,
      `start ${second}`,
      `end ${second}`,
    ]);
  });

  it("leaves the comment as it was when the branch cannot be read, and the summary then says it counts this job only", async () => {
    const r = reposWith();
    const item = await withPull(r);
    assert.equal((await plan(r.work, item)).code, 0);
    const before = metricsBody(item.host);
    const other = cloneBranch(r);
    const file = summaryFile();
    const bin = gitThat(
      ITS_LOOK,
      `echo "origin does not answer, on purpose" >&2\nexit 1`,
    );
    const env = { ...CI, GITHUB_STEP_SUMMARY: file };
    const result = await plan(other, item, env, {}, bin);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(metricsBody(item.host), before);
    assert.match(
      result.stderr,
      /^winch step: the journal could not be read for the metrics comment: the branch winch-metrics could not be read: origin does not answer, on purpose$/m,
    );
    assert.match(
      result.stderr,
      /^winch step: the metrics comment on \S+ is left as it was without the journal$/m,
    );
    assert.match(
      result.stderr,
      /^winch step: the job summary counts this job only: the branch winch-metrics could not be read: origin does not answer, on purpose$/m,
    );
    const text = readFileSync(file, "utf8");
    assert.match(text, /^### Metrics for 1\\: this job only$/m);
    assert.match(
      text,
      /^- \*\*Not the item's totals:\*\* The numbers count only the attempts this job made/m,
    );
    assert.match(text, /^- \*\*Attempts:\*\* 1$/m);
    assert.match(
      text,
      /^- \*\*Item's record:\*\* The execution record counts 2 ended attempts/m,
    );
  });

  it("writes the item's totals into the job summary, by step, after what the file holds, as text", async () => {
    const r = reposWith();
    const item = await withPull(r);
    await appendToBranch(
      clone(r),
      [
        startOf("b1", { step: "<b>@alice|x" }),
        endOf("b1", { costUsd: 1.5 }),
        startOf("b2"),
      ],
      gitEnv,
    );
    const file = summaryFile();
    writeFile(file, "an earlier step wrote this\n");
    const result = await plan(r.work, item, {
      ...CI,
      GITHUB_STEP_SUMMARY: file,
    });
    assert.equal(result.code, 0, result.stderr);
    const text = readFileSync(file, "utf8");
    assert.match(text, /^an earlier step wrote this\n### Metrics for 1\n/);
    assert.match(text, /^- \*\*Attempts:\*\* 3, 1 without an end record$/m);
    assert.match(
      text,
      /^- \*\*Cost:\*\* <span>\$<\/span>1\.51, without 1 attempt of unknown cost$/m,
    );
    assert.match(
      text,
      /^\| \\<b\\><span>@<\/span>alice\\\|x \| 1 \| <span>\$<\/span>1\.50 \|$/m,
    );
    assert.match(
      text,
      /^\| plan \| 2 \| <span>\$<\/span>0\.01, without 1 attempt of unknown cost \|$/m,
    );
    assert.equal(text.match(/^### Metrics/gm)?.length, 1);
  });

  it("writes no summary outside CI or without the variable, and says on stderr when the file cannot be written", async () => {
    const r = reposWith();
    const item = await withPull(r);
    const file = summaryFile();
    const local = await plan(r.work, item, { GITHUB_STEP_SUMMARY: file });
    assert.equal(local.code, 0, local.stderr);
    assert.equal(existsSync(file), false);
    const empty = await plan(r.work, item, { ...CI, GITHUB_STEP_SUMMARY: "" });
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stderr, "");
    mkdirSync(file);
    const result = await plan(r.work, item, {
      ...CI,
      GITHUB_STEP_SUMMARY: file,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stderr,
      /^winch step: the job summary was not written: EISDIR/m,
    );
  });
});

const TWO_PHASES: Record<string, Turn[]> = {
  plan: [{ phases: 2 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
};

/** `winch run` up to the code review, which this table of steps does not have. */
async function runToReview(
  r: Repos,
  host: MemoryHost,
  tracker: ReturnType<typeof trackerWith>,
  env: Record<string, string>,
  front = "",
) {
  const out = { stdout: "", stderr: "" };
  const base = envWith(runAgent(scratch, TWO_PHASES).bin, env);
  if (front) base.PATH = [front, base.PATH].join(delimiter);
  const code = await run(
    ["run", "1"],
    {
      stdout: (text) => {
        out.stdout += text;
      },
      stderr: (text) => {
        out.stderr += text;
      },
    },
    {
      cwd: r.work,
      env: base,
      tracker: () => tracker,
      host: () => host,
      steps: STEPS_BEFORE_REVIEW,
    },
  );
  return { code, ...out };
}

describe("a branch that is not there (finding 1 of round 1)", () => {
  for (const refused of [true, false]) {
    it(`${refused ? "counts this job only and names the records that did not reach the branch, when every push is refused" : "counts the item when the branch takes every record"}, over two jobs`, async () => {
      const r = reposWith();
      if (refused) refuseBranch(r);
      const item = await withPull(r);
      assert.equal((await plan(r.work, item)).code, 0);
      const file = summaryFile();
      const other = cloneBranch(r);
      const two = await plan(other, item, { ...CI, GITHUB_STEP_SUMMARY: file });
      assert.equal(two.code, 0, two.stderr);
      const text = readFileSync(file, "utf8");
      const body = metricsBody(item.host);
      const notice =
        /^- \*\*Not on the branch:\*\* 2 records of this job did not reach winch\\?-metrics; other jobs' records may be missing too\.$/m;
      if (refused) {
        assert.match(text, /^### Metrics for 1\\: this job only$/m);
        assert.match(text, /^- \*\*Not the item's totals:\*\*/m);
        assert.match(text, notice);
        // The comment is written, and says what is missing.
        assert.match(body, notice);
        assert.match(body, /^- \*\*Attempts:\*\* 1$/m);
      } else {
        assert.match(text, /^### Metrics for 1$/m);
        assert.doesNotMatch(text, /Not the item's totals|Not on the branch/);
        assert.doesNotMatch(body, /Not on the branch/);
        assert.match(body, /^- \*\*Attempts:\*\* 2$/m);
      }
    });
  }

  it("reads a branch that is not there, while this job holds no record of the item, as an empty and whole journal", async () => {
    const r = reposWith();
    const at = {
      repoDir: r.work,
      item: "1",
      setup: parseSetup(MAIN_SETUP),
      place: "ci" as const,
      env: gitEnv,
    };
    const journal = await itemJournal(at);
    assert.deepEqual(journal, {
      attempts: [],
      collected: { unreadable: 0, missing: 0, whole: true },
    });
    assert.equal(jobSummaryContent("1", null, journal).title, "Metrics for 1");
    assert.equal(hasBranch(r), false);
  });
});

describe("winch run on CI (#71)", () => {
  it("writes no job summary when the run stops before it entered the item's branch (finding 4 of round 1)", async () => {
    const r = reposWith();
    const file = summaryFile();
    const result = await runToReview(
      r,
      new MemoryHost(),
      trackerWith(false, "### What\n\nA greeting.\n"),
      { ...CI, GITHUB_STEP_SUMMARY: file },
    );
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /Done when/);
    assert.equal(existsSync(file), false);
  });

  it("writes the metrics comment of the pull request from the branch, and one job summary at its end", async () => {
    const r = reposWith();
    const host = new MemoryHost();
    // An attempt of another job, which the record of this clone does not count.
    await appendToBranch(clone(r), [startOf("b1"), endOf("b1")], gitEnv);
    const file = summaryFile();
    const result = await runToReview(r, host, trackerWith(), {
      ...CI,
      GITHUB_STEP_SUMMARY: file,
    });
    assert.match(result.stderr, /reached review \(round 1\)/);
    const body = metricsBody(host);
    assert.match(body, /^- \*\*Attempts:\*\* 5$/m);
    assert.ok(body.includes("| b1 |"));
    assert.match(
      body,
      /^- \*\*Item's record:\*\* The execution record counts 4 ended attempts/m,
    );
    const text = readFileSync(file, "utf8");
    assert.equal(text.match(/^### Metrics for 1$/gm)?.length, 1);
    assert.match(text, /^- \*\*Attempts:\*\* 5$/m);
    assert.match(
      text,
      /^\| plan \| 2 \| .*\n\| plan-review \| 1 \| .*\n\| phase \| 2 \| /m,
    );
  });

  for (const [what, metricsFails, newState, second] of [
    [
      "the metrics comment written, the state comment overwritten",
      false,
      false,
      "a second metrics comment",
    ],
    [
      "both written anew",
      false,
      true,
      "a second metrics comment and a second state comment",
    ],
    [
      "the metrics comment not written, the state comment written anew",
      true,
      true,
      "a second state comment",
    ],
  ] as const) {
    it(`names a second comment only for one that was written: ${what} (point 5)`, async () => {
      const r = reposWith();
      const host = new MemoryHost();
      const tracker = trackerWith();
      const hook = join(r.origin, "hooks", "pre-receive");
      writeFile(
        hook,
        '#!/bin/sh\nwhile read old new ref; do\n  if git log -1 --format=%s "$new" | grep -q "^Record the comments"; then echo "refused on purpose" >&2; exit 1; fi\ndone\n',
      );
      chmodSync(hook, 0o755);
      if (metricsFails) host.fail("comment");
      // The four steps before the action write no state comment, so the one it writes is new.
      if (newState) tracker.fail("state", 4);
      const result = await runToReview(r, host, tracker, {});
      const line = result.stderr
        .split("\n")
        .find((text) => text.includes("did not reach origin"));
      assert.ok(
        line?.includes(`would write ${second}, and once it pushes`),
        result.stderr,
      );
    });
  }

  it("names the commit, not a divergence, when the commit of the comments' identifiers fails", async () => {
    const r = reposWith();
    const bin = gitThat(
      '*" commit-tree "*"Record the comments of item"*',
      '    echo "refused on purpose" >&2\n    exit 1',
    );
    const host = new MemoryHost();
    const result = await runToReview(r, host, trackerWith(), {}, bin);
    const line = result.stderr
      .split("\n")
      .find((text) => text.includes("did not reach origin"));
    assert.match(line ?? "", /the commit failed: .*refused on purpose/);
    assert.doesNotMatch(line ?? "", /has diverged/);
  });
});

describe("the numbers of the comment and the summary (the answer's rule on totals)", () => {
  const attempts = attemptsOf([
    startOf("a1"),
    endOf("a1", { costUsd: 0.1 }),
    startOf("a2", { step: "phase" }),
    endOf("a2", { costUsd: 0.2 }),
    startOf("a3", { step: "phase" }),
  ]);
  const journal = {
    attempts,
    collected: { unreadable: 0, missing: 0, whole: true },
  };
  const fieldOf = (
    content: ReturnType<typeof metricsContent>,
    name: string,
  ): string | undefined =>
    content.fields.find((field) => field.name === name)?.value;
  const same = { attempts: 2, knownCostUsd: 0.3, unknownCostAttempts: 0 };

  it("takes attempts and cost from the journal, also when the record counts more, and gives the record's beside them", () => {
    const counters = { attempts: 7, knownCostUsd: 9, unknownCostAttempts: 1 };
    for (const content of [
      metricsContent("1", counters, journal),
      jobSummaryContent("1", counters, journal),
    ]) {
      assert.equal(fieldOf(content, "Attempts"), "3, 1 without an end record");
      assert.equal(
        fieldOf(content, "Cost"),
        "$0.30, without 1 attempt of unknown cost",
      );
      assert.match(
        fieldOf(content, "Item's record") ?? "",
        /^The execution record counts 7 ended attempts and the cost \$9\.00, without 1 attempt of unknown cost; the numbers here count the 2 ended in the journal\./,
      );
    }
  });

  it("gives the record's numbers when only the attempts, only the cost or only the unknown costs differ, and not when they agree", () => {
    const shown = (counters: typeof same) =>
      fieldOf(metricsContent("1", counters, journal), "Item's record");
    // 0.1 + 0.2 is not 0.3 in binary; the record rounds.
    assert.equal(shown(same), undefined);
    assert.notEqual(shown({ ...same, attempts: 3 }), undefined);
    assert.notEqual(shown({ ...same, knownCostUsd: 0.31 }), undefined);
    assert.notEqual(shown({ ...same, unknownCostAttempts: 1 }), undefined);
  });

  it("says when the record could not be read, and writes no table without an attempt", () => {
    assert.match(
      fieldOf(jobSummaryContent("1", null, journal), "Item's record") ?? "",
      /could not be read/,
    );
    const none = jobSummaryContent(
      "1",
      { attempts: 0, knownCostUsd: 0, unknownCostAttempts: 0 },
      { attempts: [], collected: { unreadable: 0, missing: 0, whole: true } },
    );
    assert.deepEqual(none.sections, []);
    assert.equal(fieldOf(none, "Cost"), "none");
    assert.equal(fieldOf(none, "Item's record"), undefined);
  });

  it("drops a key that is not published from a record", () => {
    assert.deepEqual(publishedRecord(startOf("a1", { x: 1 })), startOf("a1"));
  });
});
