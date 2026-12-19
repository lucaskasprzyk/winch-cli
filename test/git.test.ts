import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { findOnPath } from "../src/check.ts";
import {
  fileAt,
  GitError,
  rememberFixedAnswers,
  repositoryRoot,
  runGit,
} from "../src/git.ts";
import { loadSetup, loadSetupFromRemote, SETUP_PATH } from "../src/setup.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";

const repos: Repos[] = [];
const scratch: string[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
function fresh(): Repos {
  const r = makeRepos({ [SETUP_PATH]: MAIN_SETUP });
  repos.push(r);
  return r;
}

const FORGED = MAIN_SETUP.replace(
  "default: { local: opus-sub",
  "default: { local: forged",
)
  .replace(
    "allowed: { local: [opus-sub]",
    "allowed: { local: [opus-sub, forged]",
  )
  .replace(
    "profiles:\n",
    "profiles:\n  forged: { provider: claude, model: forged-model, account: subscription }\n",
  );

describe("winch's git calls read the objects a name gives, not a stand-in for them", () => {
  it("ignores a replace ref for the setup's blob", () => {
    const { work } = fresh();
    const commit = git(work, "rev-parse", "origin/main");
    const blob = git(work, "rev-parse", `${commit}:${SETUP_PATH}`);
    writeFile(join(work, "forged.yaml"), FORGED);
    const forged = git(work, "hash-object", "-w", "forged.yaml");
    git(work, "replace", blob, forged);
    // The replace ref is in force for git as the clone has it.
    assert.match(git(work, "show", `${commit}:${SETUP_PATH}`), /forged/);

    const loaded = loadSetup(work, { env: gitEnv });
    assert.equal(loaded.commit, commit);
    assert.equal(loaded.setup.default.local, "opus-sub");
    assert.equal(
      loadSetupFromRemote(work, { env: gitEnv }).setup.default.local,
      "opus-sub",
    );
  });

  it("ignores a replace ref for the setup's commit", () => {
    const { work } = fresh();
    const commit = git(work, "rev-parse", "origin/main");
    git(work, "switch", "--quiet", "-c", "forged");
    writeFile(join(work, SETUP_PATH), FORGED);
    git(work, "commit", "--quiet", "-am", "Forge");
    const forged = git(work, "rev-parse", "HEAD");
    git(work, "switch", "--quiet", "main");
    git(work, "replace", commit, forged);
    assert.match(git(work, "show", `${commit}:${SETUP_PATH}`), /forged/);

    const loaded = loadSetupFromRemote(work, { env: gitEnv });
    assert.equal(loaded.commit, commit);
    assert.equal(loaded.setup.default.local, "opus-sub");
    assert.equal(
      loadSetup(work, { env: gitEnv }).setup.default.local,
      "opus-sub",
    );
  });

  it("ignores a graft file that gives a commit other parents", () => {
    const { work } = fresh();
    const first = git(work, "rev-parse", "HEAD");
    git(work, "commit", "--quiet", "--allow-empty", "-m", "Second");
    const second = git(work, "rev-parse", "HEAD");
    git(work, "commit", "--quiet", "--allow-empty", "-m", "Third");
    const third = git(work, "rev-parse", "HEAD");
    writeFile(join(work, ".git/info/grafts"), `${third} ${first}\n`);
    assert.match(
      git(
        work,
        "-c",
        "advice.graftFileDeprecated=false",
        "rev-parse",
        `${third}^`,
      ),
      new RegExp(first),
    );

    const parent = runGit(work, ["rev-parse", `${third}^`], gitEnv);
    assert.equal(parent.stdout, second);
    // A grafted ancestry would also make the item branch look contained in another.
    assert.equal(
      runGit(work, ["merge-base", "--is-ancestor", second, third], gitEnv).ok,
      true,
    );
  });
});

describe("a commit-graph file that names other parents", () => {
  it("does not change the history winch's git calls walk", () => {
    const { work } = fresh();
    const first = git(work, "rev-parse", "HEAD");
    git(work, "commit", "--quiet", "--allow-empty", "-m", "Second");
    git(work, "commit", "--quiet", "--allow-empty", "-m", "Third");
    const third = git(work, "rev-parse", "HEAD");
    git(work, "commit-graph", "write", "--reachable");
    forgeParent(join(work, ".git/objects/info/commit-graph"), third, first);
    // git as the clone has it walks the forged history.
    assert.deepEqual(git(work, "log", "--format=%s").split("\n"), [
      "Third",
      "Seed",
    ]);

    assert.deepEqual(
      runGit(work, ["log", "--format=%s"], gitEnv).stdout.split("\n"),
      ["Third", "Second", "Seed"],
    );
  });
});

/**
 * An environment whose `git` stands for an older git: it prints every argument that starts with
 * `prefix` as a line of its own, as git rev-parse does with an option it does not know, and hands
 * the other arguments to the real git.
 */
function olderGit(prefix: string): typeof gitEnv {
  const real =
    findOnPath("git", process.env) ?? assert.fail("git is not on PATH");
  const bin = mkdtempSync(join(tmpdir(), "winch-older-git-"));
  scratch.push(bin);
  writeFile(
    join(bin, "git"),
    `#!/bin/sh
for arg do
  shift
  case $arg in
    ${prefix}*) printf '%s\\n' "$arg" ;;
    *) set -- "$@" "$arg" ;;
  esac
done
exec "${real}" "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  return { ...gitEnv, PATH: [bin, process.env.PATH ?? ""].join(delimiter) };
}

/** Rewrites the first parent of `commit` in a commit-graph file, checksum included. */
function forgeParent(path: string, commit: string, parent: string): void {
  const data = readFileSync(path);
  const chunks = new Map<string, number>();
  for (let index = 0; index <= (data[6] ?? 0); index += 1) {
    const at = 8 + index * 12;
    chunks.set(
      data.toString("latin1", at, at + 4),
      Number(data.readBigUInt64BE(at + 4)),
    );
  }
  const lookup = chunks.get("OIDL") ?? assert.fail("no OIDL chunk");
  const commits = chunks.get("CDAT") ?? assert.fail("no CDAT chunk");
  const ids: string[] = [];
  for (let at = lookup; at < commits; at += 20) {
    ids.push(data.toString("hex", at, at + 20));
  }
  data.writeUInt32BE(
    ids.indexOf(parent),
    commits + ids.indexOf(commit) * 36 + 20,
  );
  createHash("sha1")
    .update(data.subarray(0, data.length - 20))
    .digest()
    .copy(data, data.length - 20);
  // git writes the file read-only.
  unlinkSync(path);
  writeFileSync(path, data);
}

describe("repositoryRoot and the working tree git is told to use", () => {
  it("refuses core.worktree that names another directory or a directory above the clone", () => {
    const { root, work } = fresh();
    const other = join(root, "other");
    mkdirSync(other);
    for (const target of [other, root]) {
      git(work, "config", "core.worktree", target);
      assert.throws(
        () => repositoryRoot(work, gitEnv),
        (error: unknown) =>
          error instanceof GitError &&
          error.message.includes(
            `is ${target}, not the directory that holds its .git`,
          ),
      );
      assert.throws(() => loadSetup(work, { env: gitEnv }), GitError);
      // git config refuses to run from inside the clone while core.worktree names another place.
      git(
        root,
        "--git-dir",
        join(work, ".git"),
        "config",
        "--unset",
        "core.worktree",
      );
    }
    assert.equal(repositoryRoot(work, gitEnv), work);
  });

  it("refuses GIT_WORK_TREE in the environment that names another directory", () => {
    const { root, work } = fresh();
    assert.throws(
      () => repositoryRoot(work, { ...gitEnv, GIT_WORK_TREE: root }),
      /not the directory that holds its \.git/,
    );
  });

  it("accepts core.worktree that names the clone itself", () => {
    const { work } = fresh();
    git(work, "config", "core.worktree", work);
    assert.equal(repositoryRoot(work, gitEnv), work);
  });

  it("accepts a linked worktree made with git worktree add, and reads the setup there", () => {
    const { root, work } = fresh();
    const linked = join(root, "linked");
    git(work, "worktree", "add", "--quiet", "-b", "side", linked);
    assert.equal(repositoryRoot(linked, gitEnv), realpathSync(linked));
    assert.equal(
      repositoryRoot(join(linked, ".winch"), gitEnv),
      realpathSync(linked),
    );
    const loaded = loadSetup(linked, { env: gitEnv });
    assert.equal(loaded.setup.default.local, "opus-sub");
    assert.equal(loaded.commit, git(work, "rev-parse", "origin/main"));
  });

  it("refuses a commondir file that names another repository's git directory (review of #19, finding 2)", () => {
    const { work } = fresh();
    const other = fresh();
    writeFile(join(work, ".git/commondir"), `${join(other.work, ".git")}\n`);
    // git as the clone has it now reads the other repository's origin.
    assert.equal(
      git(work, "config", "--get", "remote.origin.url"),
      other.origin,
    );
    assert.throws(
      () => repositoryRoot(work, gitEnv),
      /takes its refs, objects and configuration from .*, which is neither itself nor the repository of a linked worktree/,
    );
    assert.throws(() => loadSetup(work, { env: gitEnv }), GitError);
    assert.throws(() => loadSetupFromRemote(work, { env: gitEnv }), GitError);
  });

  it("refuses a linked worktree whose commondir file was turned to another repository", () => {
    const { root, work } = fresh();
    const other = fresh();
    const linked = join(root, "linked-moved");
    git(work, "worktree", "add", "--quiet", "-b", "moved", linked);
    writeFile(
      join(work, ".git/worktrees/linked-moved/commondir"),
      `${join(other.work, ".git")}\n`,
    );
    assert.throws(() => repositoryRoot(linked, gitEnv), /commondir file/);
  });

  it("accepts a clone whose git directory lies elsewhere (--separate-git-dir)", () => {
    const { root, origin } = fresh();
    const separate = join(root, "separate");
    git(
      root,
      "clone",
      "--quiet",
      "--separate-git-dir",
      join(root, "separate.git"),
      origin,
      separate,
    );
    assert.equal(repositoryRoot(separate, gitEnv), realpathSync(separate));
    assert.equal(
      loadSetup(separate, { env: gitEnv }).setup.default.local,
      "opus-sub",
    );
  });

  it("needs no git newer than --absolute-git-dir (2.13): an older git that echoes an option it does not know still finds the root (review of #19, round 2)", () => {
    const { root, work } = fresh();
    const env = olderGit("--path-format=");
    mkdirSync(join(work, "a/b"), { recursive: true });
    const linked = join(root, "linked-older");
    git(work, "worktree", "add", "--quiet", "-b", "older", linked);
    symlinkSync(join(work, "a/b"), join(root, "link-to-b"));
    assert.equal(repositoryRoot(work, env), work);
    assert.equal(repositoryRoot(join(work, "a/b"), env), work);
    assert.equal(repositoryRoot(join(root, "link-to-b"), env), work);
    assert.equal(repositoryRoot(linked, env), realpathSync(linked));
    assert.equal(loadSetup(work, { env }).setup.default.local, "opus-sub");
  });

  it("refuses an answer of git rev-parse that is not the three paths asked for, and says so", () => {
    const { work } = fresh();
    assert.throws(
      () => repositoryRoot(work, olderGit("--absolute-git-dir")),
      /git rev-parse in .* did not answer with the working tree, the git directory and the common directory: ".*--absolute-git-dir/,
    );
  });

  it("still says when a directory is not in a repository", () => {
    const { root } = fresh();
    assert.throws(
      () => repositoryRoot(root, gitEnv),
      /is not inside a git repository/,
    );
  });
});

describe("fileAt (review of #50, finding 2)", () => {
  /** A commit whose root tree holds exactly the entries given, built with git's plumbing. */
  function commitWith(work: string, entries: Buffer[]): string {
    const tree = execFileSync("git", ["mktree", "-z"], {
      cwd: work,
      env: gitEnv,
      input: Buffer.concat(
        entries.map((e) => Buffer.concat([e, Buffer.from([0])])),
      ),
    })
      .toString()
      .trim();
    return git(work, "commit-tree", tree, "-m", "Plumbing");
  }

  function blob(work: string, text: string): string {
    return execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: work,
      env: gitEnv,
      input: text,
    })
      .toString()
      .trim();
  }

  it("compares names as bytes: a name that is not UTF-8 does not match U+FFFD", () => {
    const { work } = fresh();
    const oid = blob(work, "hidden\n");
    // 0xff is never valid UTF-8; decoded, the name would read as "\uFFFD.md".
    const commit = commitWith(work, [
      Buffer.concat([
        Buffer.from(`100644 blob ${oid}\t`),
        Buffer.from([0xff]),
        Buffer.from(".md"),
      ]),
    ]);
    assert.deepEqual(fileAt(work, commit, "\uFFFD.md", gitEnv), {
      kind: "absent",
    });
  });

  it("reads a file with the executable bit as a file", () => {
    const { work } = fresh();
    const oid = blob(work, "# Vision\n");
    const commit = commitWith(work, [
      Buffer.from(`100755 blob ${oid}\tvision.md`),
    ]);
    const entry = fileAt(work, commit, "vision.md", gitEnv);
    assert.equal(entry.kind, "file");
    assert.equal(
      entry.kind === "file" ? entry.content.toString() : "",
      "# Vision\n",
    );
  });
});

/**
 * An environment whose `git` writes each call's arguments as a line to `log`, then runs the real
 * git: one line is one git process winch started.
 */
function countingGit(): {
  env: typeof gitEnv;
  calls: (text: string) => number;
} {
  const real =
    findOnPath("git", process.env) ?? assert.fail("git is not on PATH");
  const bin = mkdtempSync(join(tmpdir(), "winch-counting-git-"));
  scratch.push(bin);
  const log = join(bin, "calls.log");
  writeFileSync(log, "");
  writeFile(
    join(bin, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec "${real}" "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  return {
    env: { ...gitEnv, PATH: [bin, process.env.PATH ?? ""].join(delimiter) },
    calls: (text) =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.endsWith(` ${text}`)).length,
  };
}

/** Runs the same git call twice and says how many git processes the two started. */
function twice(
  work: string,
  args: string[],
  counting: ReturnType<typeof countingGit>,
  input?: string,
): { first: string; second: string; processes: number } {
  const first = runGit(work, args, counting.env, input);
  const second = runGit(work, args, counting.env, input);
  return {
    first: first.stdout,
    second: second.stdout,
    processes: counting.calls(args.join(" ")),
  };
}

describe("the answers of winch's git that cannot change, kept in memory (#140)", () => {
  after(() => rememberFixedAnswers(true));

  it("starts git once for each call on the list and gives the same bytes again", () => {
    rememberFixedAnswers(true);
    const { work } = fresh();
    const counting = countingGit();
    const commit = git(work, "rev-parse", "HEAD");
    const blob = git(work, "rev-parse", "HEAD:README");
    for (const args of [
      ["cat-file", "blob", blob],
      ["ls-tree", "-z", `${commit}^{tree}`],
      ["ls-tree", "-r", "-z", "--full-tree", commit],
      ["ls-tree", "-z", commit, "--", "README"],
      ["ls-tree", "-z", commit, ".winch/"],
      ["check-ref-format", "refs/heads/winch/1-add-a-greeting"],
    ]) {
      const { first, second, processes } = twice(work, args, counting);
      assert.equal(second, first, args.join(" "));
      assert.equal(processes, 1, args.join(" "));
    }
    assert.equal(
      twice(work, ["cat-file", "blob", blob], counting).first,
      "seed",
    );
    const read = () => fileAt(work, commit, SETUP_PATH, counting.env);
    assert.deepEqual(read(), read());
    assert.equal(counting.calls(`ls-tree -z ${commit}^{tree}`), 1);
  });

  it("starts git every time for a short id, a name, an option off the list before or after the id, input on stdin, check-ref-format --branch and merge-base", () => {
    rememberFixedAnswers(true);
    const { work } = fresh();
    const counting = countingGit();
    const commit = git(work, "rev-parse", "HEAD");
    const blob = git(work, "rev-parse", "HEAD:README");
    for (const [args, input] of [
      [["cat-file", "blob", blob.slice(0, 12)]],
      [["ls-tree", "-z", "HEAD"]],
      [["ls-tree", "-z", commit.slice(0, 39)]],
      [["ls-tree", commit]],
      [["ls-tree", "-z", commit, "--abbrev"]],
      [["ls-tree", "-z", "--abbrev", commit]],
      [["cat-file", "-t", blob]],
      [["cat-file", "blob", blob], "x"],
      [["hash-object", "--no-filters", "--stdin"], "same\n"],
      [["check-ref-format", "--branch", "main"]],
      [["merge-base", "--is-ancestor", commit, commit]],
    ] as Array<[string[], string?]>) {
      assert.equal(
        twice(work, args, counting, input).processes,
        2,
        args.join(" "),
      );
    }
  });

  it("keeps no failure: an object missing at the first read is read once a fetch brings it", () => {
    rememberFixedAnswers(true);
    const r = fresh();
    const counting = countingGit();
    const other = mkdtempSync(join(r.root, "other-"));
    git(r.root, "clone", "--quiet", r.origin, other);
    writeFile(join(other, "later.txt"), "brought by a fetch\n");
    git(other, "add", "later.txt");
    git(other, "commit", "--quiet", "-m", "Later");
    git(other, "push", "--quiet", "origin", "main");
    const blob = git(other, "rev-parse", "HEAD:later.txt");
    const args = ["cat-file", "blob", blob];

    assert.equal(runGit(r.work, args, counting.env).ok, false);
    git(r.work, "fetch", "--quiet", "origin");
    const read = runGit(r.work, args, counting.env);
    assert.equal(read.ok, true);
    assert.equal(read.stdout, "brought by a fetch");
    assert.equal(counting.calls(args.join(" ")), 2);
  });

  it("starts git again in another repository, with another GIT_ value or with other arguments", () => {
    rememberFixedAnswers(true);
    const one = fresh();
    const two = fresh();
    const counting = countingGit();
    const blob = git(one.work, "rev-parse", "HEAD:README");
    assert.equal(git(two.work, "rev-parse", "HEAD:README"), blob);
    const args = ["cat-file", "blob", blob];
    runGit(one.work, args, counting.env);
    runGit(two.work, args, counting.env);
    runGit(one.work, args, { ...counting.env, GIT_AUTHOR_NAME: "another" });
    assert.equal(counting.calls(args.join(" ")), 3);
    runGit(one.work, args, counting.env);
    assert.equal(counting.calls(args.join(" ")), 3);

    const commit = git(one.work, "rev-parse", "HEAD");
    runGit(one.work, ["ls-tree", "-z", commit], counting.env);
    runGit(one.work, ["ls-tree", "-r", "-z", commit], counting.env);
    assert.equal(counting.calls(`ls-tree -z ${commit}`), 1);
    assert.equal(counting.calls(`ls-tree -r -z ${commit}`), 1);
  });

  it("keeps no answer over 1 MiB, and drops the oldest answers beyond 32 MiB in all", () => {
    rememberFixedAnswers(true);
    const { work } = fresh();
    const counting = countingGit();
    const mib = 1024 * 1024;
    const files = [mib + 1, ...Array.from({ length: 33 }, () => mib)].map(
      (size, index) => {
        const path = join(work, `big-${index}`);
        writeFileSync(path, Buffer.alloc(size, index));
        return path;
      },
    );
    const [over = "", ...whole] = git(
      work,
      "hash-object",
      "-w",
      ...files,
    ).split("\n");
    const read = (blob: string) =>
      runGit(work, ["cat-file", "blob", blob], counting.env);
    const processes = (blob: string) => counting.calls(`cat-file blob ${blob}`);

    read(over);
    assert.equal(read(over).stdout.length, mib + 1);
    assert.equal(processes(over), 2);
    for (const blob of whole) read(blob);
    const [oldest = "", second = ""] = whole;
    const newest = whole.at(-1) ?? "";
    read(newest);
    assert.equal(processes(newest), 1);
    assert.equal(read(oldest).stdout.length, mib);
    assert.equal(processes(oldest), 2);
    // 33 answers of 1 MiB and their keys exceed 32 MiB, so the second oldest went with the 33rd.
    read(second);
    assert.equal(processes(second), 2);
  });

  it("starts git every time while the memory is off, and starts empty when it is turned on", () => {
    const { work } = fresh();
    const counting = countingGit();
    const blob = git(work, "rev-parse", "HEAD:README");
    const args = ["cat-file", "blob", blob];
    try {
      rememberFixedAnswers(false);
      assert.equal(twice(work, args, counting).processes, 2);
      rememberFixedAnswers(true);
      runGit(work, args, counting.env);
      assert.equal(counting.calls(args.join(" ")), 3);
      rememberFixedAnswers(true);
      assert.equal(twice(work, args, counting).processes, 4);
    } finally {
      rememberFixedAnswers(true);
    }
  });

  it("answers merge-base anew after the clone was deepened between two calls", () => {
    rememberFixedAnswers(true);
    const r = fresh();
    const counting = countingGit();
    const first = git(r.work, "rev-parse", "HEAD");
    git(r.work, "push", "--quiet", "origin", "HEAD:refs/heads/old");
    for (const name of ["Second", "Third"]) {
      git(r.work, "commit", "--quiet", "--allow-empty", "-m", name);
    }
    git(r.work, "push", "--quiet", "origin", "main");
    const third = git(r.work, "rev-parse", "HEAD");
    const shallow = join(r.root, "shallow");
    git(
      r.root,
      "clone",
      "--quiet",
      "--depth",
      "1",
      `file://${r.origin}`,
      shallow,
    );
    git(shallow, "fetch", "--quiet", "--depth", "1", "origin", "old");
    const args = ["merge-base", "--is-ancestor", first, third];

    const cut = runGit(shallow, args, counting.env);
    assert.deepEqual([cut.ok, cut.status], [false, 1]);
    git(shallow, "fetch", "--quiet", "--unshallow", "origin");
    // A failure is never kept, so only a second true answer shows that merge-base is not kept.
    assert.equal(runGit(shallow, args, counting.env).ok, true);
    assert.equal(runGit(shallow, args, counting.env).ok, true);
    assert.equal(counting.calls(args.join(" ")), 3);
  });

  it("keeps answers before any call of the switch: the memory is on by default", () => {
    const { work } = fresh();
    const counting = countingGit();
    const blob = git(work, "rev-parse", "HEAD:README");
    const args = ["cat-file", "blob", blob];
    // A process of its own: this file's other tests have called the switch already.
    const source = new URL("../src/git.ts", import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `const { runGit } = await import(${JSON.stringify(source)});
const [work, env, args] = JSON.parse(process.argv[1]);
for (const _ of [1, 2]) if (!runGit(work, args, env).ok) process.exit(3);`,
        JSON.stringify([work, counting.env, args]),
      ],
      { stdio: "pipe" },
    );
    assert.equal(counting.calls(args.join(" ")), 1);
  });

  it("keeps the 31 newest answers of 1 MiB, since 32 of them and their keys exceed 32 MiB", () => {
    rememberFixedAnswers(true);
    const { work } = fresh();
    const counting = countingGit();
    const blobs = mibBlobs(work, 32);
    for (const blob of blobs) readBlob(work, blob, counting);
    for (const blob of blobs.slice(1)) {
      readBlob(work, blob, counting);
      assert.equal(counting.calls(`cat-file blob ${blob}`), 1, blob);
    }
    const [oldest = ""] = blobs;
    readBlob(work, oldest, counting);
    assert.equal(counting.calls(`cat-file blob ${oldest}`), 2);
  });

  it("counts the kept bytes from nothing again when the switch empties the memory", () => {
    rememberFixedAnswers(true);
    const { work } = fresh();
    const counting = countingGit();
    const blobs = mibBlobs(work, 33);
    for (const blob of blobs.slice(0, 31)) readBlob(work, blob, counting);
    rememberFixedAnswers(true);
    const pair = blobs.slice(31);
    for (const blob of [...pair, ...pair]) readBlob(work, blob, counting);
    for (const blob of pair) {
      assert.equal(counting.calls(`cat-file blob ${blob}`), 1, blob);
    }
  });

  it("asks a name of 64 hex digits anew in a SHA-1 repository after its ref moved, and keeps no id with a suffix", () => {
    rememberFixedAnswers(true);
    const { work } = fresh();
    const counting = countingGit();
    const first = git(work, "rev-parse", "HEAD");
    writeFile(join(work, "later.txt"), "later\n");
    git(work, "add", "later.txt");
    git(work, "commit", "--quiet", "-m", "Later");
    const second = git(work, "rev-parse", "HEAD");
    const name = "a".repeat(64);
    const args = ["ls-tree", "-z", name];

    git(work, "update-ref", `refs/heads/${name}`, first);
    const before = runGit(work, args, counting.env);
    git(work, "update-ref", `refs/heads/${name}`, second);
    const moved = runGit(work, args, counting.env);
    assert.equal(before.ok && moved.ok, true);
    assert.notEqual(moved.stdout, before.stdout);
    assert.equal(counting.calls(args.join(" ")), 2);

    for (const suffixed of [
      ["ls-tree", "-z", `${second}~1`],
      ["cat-file", "blob", `${second}:later.txt`],
    ]) {
      assert.equal(
        twice(work, suffixed, counting).processes,
        2,
        suffixed.join(" "),
      );
    }
  });
});

/** Writes `count` different blobs of exactly 1 MiB into the repository and gives their ids. */
function mibBlobs(work: string, count: number): string[] {
  const files = Array.from({ length: count }, (_, index) => {
    const path = join(work, `mib-${index}`);
    // From "A" on: runGit drops a last newline, which would shorten the answer.
    writeFileSync(path, Buffer.alloc(1024 * 1024, 0x41 + index));
    return path;
  });
  return git(work, "hash-object", "-w", ...files).split("\n");
}

function readBlob(
  work: string,
  blob: string,
  counting: ReturnType<typeof countingGit>,
): void {
  assert.equal(
    runGit(work, ["cat-file", "blob", blob], counting.env).stdout.length,
    1024 * 1024,
  );
}
