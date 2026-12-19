import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoundaryPath, Standing } from "./boundary.ts";
import { readRegularFile } from "./files.ts";
import { type Env, gitBytes, gitOrFail, gitQuiet } from "./git.ts";

// What an agent changed, taken against the commit the attempt started from: git's own list,
// from an index of winch's that holds exactly that commit, so nothing the clone's index says
// (a staged change, a skip-worktree or assume-unchanged flag) hides a change or makes one up.

/** What stands at a path in the working tree, exactly enough to tell two states apart. */
export type PathState =
  | { kind: "absent" }
  | { kind: "file"; mode: "100644" | "100755"; sha256: string }
  | { kind: "link"; target: Buffer }
  /** A repository inside, or a submodule's working tree: a directory that holds `.git`. */
  | { kind: "directory" }
  | { kind: "other"; what: string };

/** One path git lists as changed against the start commit. */
export interface ChangedPath {
  /** The name as git's bytes, relative to the repository root. */
  raw: Buffer;
  /** The name as text; exact only when `utf8`. */
  path: string;
  utf8: boolean;
  state: PathState;
}

/** A tree entry of the start commit. */
interface TreeEntry {
  mode: string;
  object: string;
}

export class ChangeError extends Error {
  override name = "ChangeError";
}

/**
 * The paths git lists as changed in the working tree against `commit`, untracked files
 * included and ignored files left out, each with what stands there now. `skip` leaves out
 * paths that are not the agent's to change (winch's own files). A rename is listed as the old
 * name gone and the new one added, so both are judged.
 */
export function listChanges(
  repoDir: string,
  commit: string,
  env: Env,
  skip: (path: string) => boolean = () => false,
): ChangedPath[] {
  return withIndex(repoDir, commit, env, (indexEnv) => {
    const listing = gitBytes(
      repoDir,
      [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--no-renames",
        "--ignore-submodules=none",
      ],
      "cannot list the changes in the working tree",
      indexEnv,
    );
    const changes: ChangedPath[] = [];
    // A submodule stays one whatever its working tree holds now, also when it was removed.
    const gitlinks = new Set(
      [...treeEntries(repoDir, commit, env)]
        .filter(([, entry]) => entry.mode === "160000")
        .map(([key]) => key),
    );
    let start = 0;
    while (start < listing.length) {
      const end = listing.indexOf(0, start);
      const record = listing.subarray(start, end === -1 ? listing.length : end);
      start = end === -1 ? listing.length : end + 1;
      if (record.length < 4) continue;
      let raw = Buffer.from(record.subarray(3));
      // A repository inside, or a submodule's directory, is listed with a slash at its end.
      if (raw.length > 1 && raw[raw.length - 1] === 0x2f) {
        raw = raw.subarray(0, -1);
      }
      const { path, utf8 } = nameOf(raw);
      if (skip(path)) continue;
      const state: PathState = gitlinks.has(pathKey(raw))
        ? { kind: "directory" }
        : stateAt(repoDir, raw);
      changes.push({ raw, path, utf8, state });
    }
    return changes;
  });
}

/** A name as git gives it, as text; `utf8` is false when the bytes are not UTF-8. */
export function nameOf(raw: Buffer): { path: string; utf8: boolean } {
  return { path: raw.toString("utf8"), utf8: isUtf8(raw) };
}

/**
 * The working tree at `raw`, never followed through a link: a path below a link or a file is
 * absent, as git sees it. A plain directory where git lists a path (a file replaced by a
 * directory) is absent too: git lists the files inside on their own. Only a directory that
 * holds `.git` is one, because git lists such a repository or submodule as a single path.
 */
export function stateAt(repoDir: string, raw: Buffer): PathState {
  const parts = split(raw);
  let path = Buffer.from(repoDir);
  let stat: Stats | null = null;
  for (const [index, part] of parts.entries()) {
    path = Buffer.concat([path, Buffer.from("/"), part]);
    try {
      stat = lstatSync(path);
    } catch {
      return { kind: "absent" };
    }
    if (index < parts.length - 1 && !stat.isDirectory()) {
      return { kind: "absent" };
    }
  }
  if (stat === null) return { kind: "absent" };
  if (stat.isSymbolicLink()) {
    return { kind: "link", target: readlinkSync(path, { encoding: "buffer" }) };
  }
  if (stat.isDirectory()) {
    try {
      lstatSync(Buffer.concat([path, Buffer.from("/.git")]));
      return { kind: "directory" };
    } catch {
      return { kind: "absent" };
    }
  }
  if (!stat.isFile())
    return { kind: "other", what: "neither a file nor a link" };
  return {
    kind: "file",
    mode: (stat.mode & 0o100) !== 0 ? "100755" : "100644",
    sha256: createHash("sha256").update(readBytes(path)).digest("hex"),
  };
}

/** A key that is equal for two states exactly when they are the same. */
export function stateKey(state: PathState): string {
  switch (state.kind) {
    case "file":
      return `file ${state.mode} ${state.sha256}`;
    case "link":
      return `link ${state.target.toString("hex")}`;
    case "other":
      return `other ${state.what}`;
    default:
      return state.kind;
  }
}

/** The key by which a path is compared and looked up: its exact bytes. */
export function pathKey(raw: Buffer): string {
  return raw.toString("latin1");
}

/** A changed path as the boundary judges it. */
export function forBoundary(change: ChangedPath): BoundaryPath {
  const { state } = change;
  const standing: Standing =
    state.kind === "link"
      ? { kind: "link", target: state.target.toString("utf8") }
      : state.kind === "file"
        ? { kind: "file" }
        : state;
  return { path: change.path, utf8: change.utf8, standing };
}

/**
 * The changes of `after` that are not as they were in `before`: a path `before` lists that
 * still stands as it stood was there before the agent started, and is not the agent's. A path
 * only `before` lists was put back to the commit by the agent, which is a change too.
 */
export function changedSince(
  before: readonly ChangedPath[],
  after: readonly ChangedPath[],
  repoDir: string,
): ChangedPath[] {
  const was = new Map(before.map((c) => [pathKey(c.raw), stateKey(c.state)]));
  const listed = new Set(after.map((c) => pathKey(c.raw)));
  const changed = after.filter(
    (c) => was.get(pathKey(c.raw)) !== stateKey(c.state),
  );
  for (const c of before) {
    if (listed.has(pathKey(c.raw))) continue;
    const now = stateAt(repoDir, c.raw);
    if (stateKey(now) !== stateKey(c.state)) changed.push({ ...c, state: now });
  }
  return changed;
}

/** A file winch adds to a tree with exact bytes. */
export interface TreeFile {
  path: string;
  content: Buffer;
}

/**
 * The tree of `commit` with the files and links of `changes` as they stand now (their bytes
 * read without the clone's filters), the absent ones removed, and `files` on top. A file whose
 * bytes are no longer the ones listed is an error: it changed after winch looked. Directories
 * and other kinds are left as `commit` holds them; the boundary keeps them out of a commit.
 */
export function treeWith(
  repoDir: string,
  commit: string,
  changes: readonly ChangedPath[],
  files: readonly TreeFile[],
  env: Env,
): string {
  const trustMode =
    gitQuiet(repoDir, ["config", "--bool", "core.fileMode"], env) !== "false";
  const start = trustMode ? null : treeEntries(repoDir, commit, env);
  return withIndex(repoDir, commit, env, (indexEnv) => {
    const zero = "0".repeat(commit.length);
    const removed: Buffer[] = [];
    const added: Buffer[] = [];
    const line = (mode: string, object: string, raw: Buffer) =>
      Buffer.concat([
        Buffer.from(`${mode} ${object}\t`),
        raw,
        Buffer.from([0]),
      ]);
    for (const change of changes) {
      const { state, raw } = change;
      if (state.kind === "absent") {
        removed.push(line("0", zero, raw));
      } else if (state.kind === "link") {
        added.push(line("120000", store(repoDir, state.target, env), raw));
      } else if (state.kind === "file") {
        const content = readBytes(
          Buffer.concat([Buffer.from(`${repoDir}/`), raw]),
        );
        if (
          createHash("sha256").update(content).digest("hex") !== state.sha256
        ) {
          throw new ChangeError(
            `${change.path} changed after winch listed it; nothing is committed from it`,
          );
        }
        // Where git does not trust the file system's modes, a file keeps the mode it had.
        const kept = start?.get(pathKey(raw))?.mode;
        const mode =
          start === null || kept === undefined || kept === "120000"
            ? state.mode
            : kept;
        added.push(line(mode, store(repoDir, content, env), raw));
      }
    }
    for (const file of files) {
      added.push(
        line(
          "100644",
          store(repoDir, file.content, env),
          Buffer.from(file.path),
        ),
      );
    }
    for (const batch of [removed, added]) {
      if (batch.length === 0) continue;
      gitOrFail(
        repoDir,
        ["update-index", "--replace", "-z", "--index-info"],
        "cannot stage the change",
        indexEnv,
        Buffer.concat(batch),
      );
    }
    return gitOrFail(
      repoDir,
      ["write-tree"],
      "cannot write the tree of the change",
      indexEnv,
    );
  });
}

/** The tree of a commit. */
export function treeOf(repoDir: string, commit: string, env: Env): string {
  return gitOrFail(
    repoDir,
    ["rev-parse", "--verify", `${commit}^{tree}`],
    `cannot read the tree of ${commit}`,
    env,
  );
}

/**
 * The diff from one tree to another as `git apply` reads it: binary files in git's binary
 * form, modes and links included, renames as a removal and an addition, and none of the
 * clone's diff drivers, prefixes or colours.
 */
export function patchBetween(
  repoDir: string,
  from: string,
  to: string,
  env: Env,
): Buffer {
  return gitBytes(
    repoDir,
    [
      "diff",
      "--binary",
      "--full-index",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-relative",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      from,
      to,
    ],
    "cannot write the diff of the attempt",
    env,
  );
}

/**
 * Puts each path back to what `tree` holds: a file or link of the tree is checked out again
 * (git's own checkout, which never writes through a link on the way and replaces what stands
 * at the path), a path the tree does not hold is removed without following a link, and a
 * directory that is left empty by it goes too. A submodule is left as it is. Ignored files are
 * not listed, so they are never touched. Returns what could not be put back, for stderr.
 */
export function putBack(
  repoDir: string,
  tree: string,
  paths: readonly ChangedPath[],
  env: Env,
): string[] {
  if (paths.length === 0) return [];
  const problems: string[] = [];
  const entries = treeEntries(repoDir, tree, env);
  const checkout: Buffer[] = [];
  for (const change of paths) {
    const entry = entries.get(pathKey(change.raw));
    if (entry?.mode === "160000") {
      problems.push(
        `${change.path} is a submodule; winch does not change a submodule's working tree`,
      );
    } else if (entry !== undefined) {
      checkout.push(change.raw, Buffer.from([0]));
    } else {
      try {
        removePath(repoDir, change.raw);
      } catch (error) {
        problems.push(
          `${change.path} could not be removed: ${(error as Error).message}`,
        );
      }
    }
  }
  if (checkout.length > 0) {
    try {
      withIndex(repoDir, tree, env, (indexEnv) =>
        gitOrFail(
          repoDir,
          ["checkout-index", "--force", "-z", "--stdin"],
          "cannot check the files out again",
          indexEnv,
          Buffer.concat(checkout),
        ),
      );
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  return problems;
}

/**
 * Removes what stands at `raw`, never what a link names: a path below a link or a file is not
 * there for git, so nothing is removed for it. Directories left empty are removed up to the root.
 */
export function removePath(repoDir: string, raw: Buffer): void {
  const parts = split(raw);
  const dirs: Buffer[] = [];
  let path = Buffer.from(repoDir);
  for (const [index, part] of parts.entries()) {
    path = Buffer.concat([path, Buffer.from("/"), part]);
    let stat: Stats;
    try {
      stat = lstatSync(path);
    } catch {
      return;
    }
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) return;
      dirs.push(path);
      continue;
    }
    // rm does not follow a link, neither at the path nor inside a directory.
    if (stat.isDirectory()) rmSync(path, { recursive: true, force: true });
    else unlinkSync(path);
  }
  for (const dir of dirs.reverse()) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

/** Every entry of a tree, recursively, by the exact bytes of its path. */
function treeEntries(
  repoDir: string,
  tree: string,
  env: Env,
): Map<string, TreeEntry> {
  const listing = gitBytes(
    repoDir,
    ["ls-tree", "-r", "-z", "--full-tree", tree],
    `cannot list ${tree}`,
    env,
  );
  const entries = new Map<string, TreeEntry>();
  let start = 0;
  while (start < listing.length) {
    const end = listing.indexOf(0, start);
    const record = listing.subarray(start, end === -1 ? listing.length : end);
    start = end === -1 ? listing.length : end + 1;
    const tab = record.indexOf(0x09);
    if (tab === -1) continue;
    const [mode = "", , object = ""] = record
      .subarray(0, tab)
      .toString("latin1")
      .split(" ");
    entries.set(pathKey(record.subarray(tab + 1)), { mode, object });
  }
  return entries;
}

/** Runs `use` with an index of winch's own that holds `tree`, removed afterwards. */
function withIndex<T>(
  repoDir: string,
  tree: string,
  env: Env,
  use: (indexEnv: Env) => T,
): T {
  const dir = mkdtempSync(join(tmpdir(), "winch-index-"));
  const indexEnv = { ...env, GIT_INDEX_FILE: join(dir, "index") };
  try {
    gitOrFail(
      repoDir,
      ["read-tree", tree],
      `cannot read ${tree} into an index`,
      indexEnv,
    );
    return use(indexEnv);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function store(repoDir: string, content: Buffer, env: Env): string {
  return gitOrFail(
    repoDir,
    ["hash-object", "-w", "--no-filters", "--stdin"],
    "cannot store the change",
    env,
    content,
  );
}

function readBytes(path: Buffer): Buffer {
  const read = readRegularFile(path);
  if ("problem" in read) {
    throw new ChangeError(`${path.toString("utf8")} is no regular file now`);
  }
  return read.content;
}

function split(raw: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let index = 0; index <= raw.length; index += 1) {
    if (index === raw.length || raw[index] === 0x2f) {
      parts.push(raw.subarray(start, index));
      start = index + 1;
    }
  }
  return parts;
}
