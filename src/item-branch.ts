import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { readOwnFile, writeOwnFile } from "./files.ts";
import { type Env, gitOrFail, gitQuiet, runGit } from "./git.ts";
import type { Item } from "./tracker/contract.ts";

export const ITEMS_DIR = ".winch/items";
/** The item's own text as the take copied it, in the item folder. */
export const REQUIREMENTS_FILE = "requirements.md";
export const BRANCH_PREFIX = "winch/";

export class BranchError extends Error {
  override name = "BranchError";
}

export interface ItemBranch {
  /** `winch/<ref>-<slug>`. */
  branch: string;
  /** `.winch/items/<ref>-<slug>`, relative to the repository root. */
  folder: string;
  /** The commit the working tree is on now. */
  start: string;
  /** The tip of the branch on the remote, fetched now; null when the remote has no such branch. */
  remoteTip: string | null;
  /**
   * This item's own files that winch took out of the working tree to move it, with the commit
   * the working tree was on before; null when winch did not have to move it.
   */
  setAside: { from: string | null; files: SetAsideFile[] } | null;
}

export interface SetAsideFile {
  path: string;
  content: Buffer;
}

/** The names of winch's own files in an item folder. */
export interface ItemFileNames {
  own: readonly string[];
}

/** The item's branch as it stands, before the working tree is moved onto it. */
export type FoundBranch = Omit<ItemBranch, "setAside">;

/**
 * Finds the item's branch and the commit it starts at without moving the working tree or
 * making a branch: a branch the remote has is fetched into its remote-tracking ref, nothing
 * else changes. A branch the remote has is taken from the remote; local commits on top of it
 * (a push that failed) are kept. A new branch would start at `baseCommit`, the commit of the
 * default branch the setup was read from. An item whose title changed keeps the branch and the
 * folder it already has.
 */
export function findItemBranch(
  repoDir: string,
  item: Pick<Item, "ref" | "title">,
  baseCommit: string,
  env: Env,
): FoundBranch {
  const name = safeRef(item.ref);
  const prefix = `refs/heads/${BRANCH_PREFIX}${name}-`;
  const listed = gitOrFail(
    repoDir,
    ["ls-remote", "--heads", "origin", `${prefix}*`],
    "cannot ask origin for the item's branch",
    env,
  );
  const remote = listed
    .split("\n")
    .map((line) => line.split("\t")[1] ?? "")
    .filter(
      (ref) =>
        ref.startsWith(prefix) && !ref.slice(prefix.length).includes("/"),
    )
    .sort();
  if (remote.length > 1) {
    throw new BranchError(
      `origin has more than one branch for item ${item.ref}: ${remote.map((ref) => ref.slice("refs/heads/".length)).join(", ")}`,
    );
  }

  let branch: string;
  let remoteTip: string | null = null;
  if (remote[0] !== undefined) {
    branch = remote[0].slice("refs/heads/".length);
    const tracking = `refs/remotes/origin/${branch}`;
    gitOrFail(
      repoDir,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "origin",
        `+refs/heads/${branch}:${tracking}`,
      ],
      `cannot fetch ${branch} from origin`,
      env,
    );
    remoteTip = gitOrFail(
      repoDir,
      ["rev-parse", "--verify", `${tracking}^{commit}`],
      `cannot resolve origin/${branch} after fetching it`,
      env,
    );
  } else {
    // A branch whose push never succeeded exists only here, under the name it got then.
    const kept = gitOrFail(
      repoDir,
      ["for-each-ref", "--format=%(refname)", `${prefix}*`],
      "cannot list the local branches",
      env,
    )
      .split("\n")
      .filter(
        (ref) =>
          ref.startsWith(prefix) && !ref.slice(prefix.length).includes("/"),
      );
    if (kept.length > 1) {
      throw new BranchError(
        `this clone has more than one branch for item ${item.ref}: ${kept.map((ref) => ref.slice("refs/heads/".length)).join(", ")}`,
      );
    }
    const folder = folderAt(repoDir, baseCommit, name, item, env);
    branch =
      kept[0]?.slice("refs/heads/".length) ??
      `${BRANCH_PREFIX}${folder ?? `${name}-${slugify(item.title)}`}`;
  }
  if (
    runGit(repoDir, ["check-ref-format", `refs/heads/${branch}`], env).ok ===
    false
  ) {
    throw new BranchError(
      `${branch} is not a valid branch name for item ${item.ref}`,
    );
  }

  const local = gitQuiet(
    repoDir,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
    env,
  );
  const start = startCommit(repoDir, branch, local, remoteTip, baseCommit, env);
  const folder = folderAt(repoDir, start, name, item, env);
  return {
    branch,
    folder: `${ITEMS_DIR}/${folder ?? branch.slice(BRANCH_PREFIX.length)}`,
    start,
    remoteTip,
  };
}

/**
 * Puts the working tree on the item's branch (`findItemBranch`), before any agent runs, and
 * makes the branch when the clone has none.
 */
export function enterItemBranch(
  repoDir: string,
  item: Item,
  baseCommit: string,
  env: Env,
  names: ItemFileNames,
): ItemBranch {
  const found = findItemBranch(repoDir, item, baseCommit, env);
  const { branch, start } = found;
  const name = safeRef(item.ref);
  const inFolder = (files: readonly string[]) =>
    new RegExp(
      `^${escapeRegExp(`${ITEMS_DIR}/${name}-`)}[^/]+/(${files.map(escapeRegExp).join("|")})$`,
    );
  const head = gitQuiet(repoDir, ["symbolic-ref", "--quiet", "HEAD"], env);
  const headCommit = gitQuiet(
    repoDir,
    ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    env,
  );
  let setAside: ItemBranch["setAside"] = null;
  if (head !== `refs/heads/${branch}` || headCommit !== start) {
    const own = inFolder(names.own);
    const files: SetAsideFile[] = [];
    const changes: string[] = [];
    for (const path of changedPaths(repoDir, env)) {
      // Only a regular file reached through real directories is taken as one winch wrote.
      const content = own.test(path) ? readOwnFile(repoDir, path) : null;
      if (content === null) changes.push(path);
      else files.push({ path, content });
    }
    if (changes.length > 0) {
      const shown = changes.slice(0, 5).join(", ");
      const more = changes.length > 5 ? ` and ${changes.length - 5} more` : "";
      throw new BranchError(
        `the working tree has changes that winch would carry onto ${branch}: ${shown}${more}; commit, stash or remove them first`,
      );
    }
    // winch writes these files again after the move, from the record it reads (src/step.ts).
    for (const file of files) unlinkSync(join(repoDir, file.path));
    try {
      gitOrFail(
        repoDir,
        ["checkout", "--quiet", "--no-track", "-B", branch, start],
        `cannot put the working tree on ${branch}`,
        env,
      );
    } catch (error) {
      for (const file of files) writeOwnFile(repoDir, file.path, file.content);
      throw error;
    }
    setAside = { from: headCommit, files };
  }
  return { ...found, setAside };
}

/** The paths `git status` reports, untracked files included; a rename reports both names. */
function changedPaths(repoDir: string, env: Env): string[] {
  const fields = gitOrFail(
    repoDir,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    "cannot read the state of the working tree",
    env,
  )
    .split("\0")
    .filter((field) => field !== "");
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? "";
    paths.push(field.slice(3));
    // A rename or copy is followed by a field that holds the old name alone.
    if (/^[RC]/.test(field) && fields[index + 1] !== undefined) {
      paths.push(fields[index + 1] ?? "");
      index += 1;
    }
  }
  return paths;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function startCommit(
  repoDir: string,
  branch: string,
  local: string | null,
  remoteTip: string | null,
  baseCommit: string,
  env: Env,
): string {
  if (remoteTip === null) {
    // Without a remote branch, a local one is kept only for commits a failed push left.
    if (local === null || isAncestor(repoDir, local, baseCommit, env)) {
      return baseCommit;
    }
    return local;
  }
  if (local === null || isAncestor(repoDir, local, remoteTip, env)) {
    return remoteTip;
  }
  if (isAncestor(repoDir, remoteTip, local, env)) return local;
  throw new BranchError(
    `the local branch ${branch} and origin/${branch} have diverged; reconcile them by hand`,
  );
}

/** Whether `ancestor` is `descendant` or a commit before it. */
export function isAncestor(
  repoDir: string,
  ancestor: string,
  descendant: string,
  env: Env,
): boolean {
  const result = runGit(
    repoDir,
    ["merge-base", "--is-ancestor", ancestor, descendant],
    env,
  );
  if (result.ok) return true;
  if (result.status === 1) return false;
  throw new BranchError(
    `cannot compare ${ancestor} with ${descendant}: ${result.stderr.trim()}`,
  );
}

/** The name of the item's folder in the tree of `commit`, or null when it has none. */
export function folderAt(
  repoDir: string,
  commit: string,
  name: string,
  item: Pick<Item, "ref">,
  env: Env,
): string | null {
  const listed = gitOrFail(
    repoDir,
    ["ls-tree", "-z", commit, `${ITEMS_DIR}/`],
    `cannot list ${ITEMS_DIR} at ${commit}`,
    env,
  );
  const folders = listed
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => (entry.split("\t")[1] ?? "").slice(ITEMS_DIR.length + 1))
    // Whatever the entry is: a link in place of the folder is refused before any write.
    .filter((entry) => entry.startsWith(`${name}-`))
    .sort();
  if (folders.length > 1) {
    throw new BranchError(
      `more than one folder for item ${item.ref} in ${ITEMS_DIR}: ${folders.join(", ")}`,
    );
  }
  return folders[0] ?? null;
}

export function safeRef(ref: string): string {
  const name = ref
    .trim()
    .replace(/^#/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|-+$/g, "");
  if (name === "")
    throw new BranchError(`item reference "${ref}" is not usable`);
  return name;
}

export function slugify(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return slug === "" ? "item" : slug;
}
