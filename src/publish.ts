import { isUtf8 } from "node:buffer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommentContent, Field } from "./content/model.ts";
import { type Env, fileAt, gitBytes, gitOrFail } from "./git.ts";
import { REQUIREMENTS_FILE } from "./item-branch.ts";
import {
  type MachinePaths,
  machinePathPlaces,
  machinePathText,
} from "./machine-paths.ts";
import { renderCostTotal } from "./metrics-report.ts";
import type { ExecutionRecord } from "./record.ts";
import type { EventContent, Item } from "./tracker/contract.ts";

export interface FileToCommit {
  /** Relative to the repository root, with `/` separators. */
  path: string;
  content: string | Buffer;
}

/**
 * Commits exactly these bytes at these paths on top of `parent` and moves `branch` to the
 * new commit; returns it, or `parent` when nothing changed. The commit is built in an index
 * of its own, so nothing else in the working tree or the clone's index can enter it, and the
 * bytes are stored as given, without the clone's filters.
 */
export function commitFiles(
  repoDir: string,
  branch: string,
  parent: string,
  files: readonly FileToCommit[],
  message: string,
  env: Env,
): string {
  const dir = mkdtempSync(join(tmpdir(), "winch-index-"));
  const indexEnv = { ...env, GIT_INDEX_FILE: join(dir, "index") };
  try {
    gitOrFail(
      repoDir,
      ["read-tree", parent],
      "cannot read the branch",
      indexEnv,
    );
    for (const file of files) {
      const blob = gitOrFail(
        repoDir,
        ["hash-object", "-w", "--no-filters", "--stdin"],
        `cannot store ${file.path}`,
        env,
        file.content,
      );
      gitOrFail(
        repoDir,
        ["update-index", "--add", "--cacheinfo", `100644,${blob},${file.path}`],
        `cannot stage ${file.path}`,
        indexEnv,
      );
    }
    const tree = gitOrFail(
      repoDir,
      ["write-tree"],
      "cannot write the tree",
      indexEnv,
    );
    const parentTree = gitOrFail(
      repoDir,
      ["rev-parse", `${parent}^{tree}`],
      "cannot read the branch's tree",
      env,
    );
    if (tree === parentTree) return parent;
    const commit = gitOrFail(
      repoDir,
      ["commit-tree", tree, "-p", parent, "-m", message],
      "cannot commit",
      env,
    );
    gitOrFail(
      repoDir,
      ["update-ref", `refs/heads/${branch}`, commit, parent],
      `cannot move ${branch} to the new commit`,
      env,
    );
    // The clone's index follows the commit for these paths, so they do not show as changed.
    gitOrFail(
      repoDir,
      ["reset", "--quiet", "--", ...files.map((file) => file.path)],
      "cannot update the index",
      env,
    );
    return commit;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Commits `tree` on top of `parent` and moves `branch` to the new commit; returns it, or
 * `parent` when the tree is the parent's. The clone's index is set to the new commit, so the
 * committed change does not show as changed: a step that changes code starts from a clean
 * working tree, so the index holds nothing of a person's.
 */
export function commitTree(
  repoDir: string,
  branch: string,
  parent: string,
  tree: string,
  message: string,
  env: Env,
): string {
  const parentTree = gitOrFail(
    repoDir,
    ["rev-parse", `${parent}^{tree}`],
    "cannot read the branch's tree",
    env,
  );
  if (tree === parentTree) return parent;
  const commit = gitOrFail(
    repoDir,
    ["commit-tree", tree, "-p", parent, "-m", message],
    "cannot commit",
    env,
  );
  gitOrFail(
    repoDir,
    ["update-ref", `refs/heads/${branch}`, commit, parent],
    `cannot move ${branch} to the new commit`,
    env,
  );
  gitOrFail(repoDir, ["reset", "--quiet"], "cannot update the index", env);
  return commit;
}

/** What the check before a push looks in, and for what. */
export interface PushCheck {
  /** Relative to the repository root, with `/` separators. */
  itemDir: string;
  paths: MachinePaths;
  /**
   * The commits origin was seen to hold in this run. Not the remote-tracking refs: one of a branch
   * deleted on origin stays in the clone, and may name the very commit it was deleted for.
   */
  onOrigin: readonly string[];
}

/**
 * The lines of the item's files that name a path of this machine, in every commit that reaches
 * origin with `commit`: a commit under the last one stays in the history too. Only what those
 * commits changed, so a file origin already holds is not looked at again; `requirements.md` is
 * the item's own text and is left out. An entry winch cannot look into is named too.
 */
export function machinePathsToPush(
  repoDir: string,
  commit: string,
  { itemDir, paths, onOrigin }: PushCheck,
  env: Env,
): string[] {
  const folder = `:(top,literal)${itemDir}`;
  const commits = gitOrFail(
    repoDir,
    [
      "rev-list",
      "--reverse",
      "--full-history",
      commit,
      "--not",
      ...onOrigin,
      "--",
      folder,
    ],
    "cannot list the commits origin does not hold",
    env,
  )
    .split("\n")
    .filter((line) => line !== "");
  const places: string[] = [];
  for (const id of commits) {
    // For a merge, only what differs from every parent: the rest is in the parents' commits.
    const at = `in commit ${id.slice(0, 12)}`;
    const names = gitBytes(
      repoDir,
      [
        "diff-tree",
        "--root",
        "-c",
        "-r",
        "-z",
        "--name-only",
        "--no-commit-id",
        "--no-renames",
        id,
        "--",
        folder,
      ],
      `cannot list what ${id} changed`,
      env,
    )
      // Byte for byte, so that a name that is not UTF-8 is seen to be one.
      .toString("latin1")
      .split("\0")
      .map((name) => Buffer.from(name, "latin1"))
      .filter(
        (name) =>
          name.length > 0 &&
          name.toString("utf8") !== `${itemDir}/${REQUIREMENTS_FILE}`,
      );
    for (const raw of names) {
      const name = raw.toString("utf8");
      if (!isUtf8(raw)) {
        places.push(
          `${JSON.stringify(name)} has a name that is not UTF-8, so winch cannot look into it, ${at}`,
        );
        continue;
      }
      const entry = fileAt(repoDir, id, name, env);
      if (entry.kind === "absent") continue;
      const content = entry.kind === "file" ? entry.content : entry.target;
      if (content === undefined) {
        places.push(
          `${entry.kind === "other" ? entry.what : name}, which winch cannot look into, ${at}`,
        );
        continue;
      }
      places.push(
        ...machinePathPlaces(
          entry.kind === "file" ? name : `the target of the link ${name}`,
          content.toString("utf8"),
          paths,
        ).map((place) => `${place} ${at}`),
      );
    }
  }
  return places;
}

/**
 * Pushes `commit` to the item's branch on origin, never with force, after the check that no
 * file of the item in it names a path of this machine (#95). Credentials come from the clone's
 * own git configuration; winch's git calls carry no token.
 */
export function pushBranch(
  repoDir: string,
  branch: string,
  commit: string,
  check: PushCheck,
  env: Env,
): void {
  const places = machinePathsToPush(repoDir, commit, check, env);
  if (places.length > 0) {
    throw new Error(
      `${branch} was not pushed: ${machinePathText(places)}; winch pushes no file of the item that names a path of this machine or that it cannot look into`,
    );
  }
  gitOrFail(
    repoDir,
    ["push", "--quiet", "origin", `${commit}:refs/heads/${branch}`],
    `cannot push ${branch} to origin`,
    env,
  );
  gitOrFail(
    repoDir,
    ["update-ref", `refs/remotes/origin/${branch}`, commit],
    `cannot record origin/${branch}`,
    env,
  );
}

export interface StateInput {
  item: Item;
  step: string;
  attemptId: string;
  /**
   * `completed` or `failed: <cause>` after an attempt; `opened <address>` or `found <address>`
   * after the action `pull-request`.
   */
  outcome: string;
  branch: string;
  record: ExecutionRecord;
  at: string;
}

/** The state comment on the item: where the item stands after the attempt that just ended. */
export function stateContent(input: StateInput): CommentContent {
  const { counters, pullRequest } = input.record;
  const fields: Field[] = [
    { name: "Step", value: input.step },
    { name: "Outcome", value: input.outcome },
    { name: "Attempt", value: input.attemptId },
    { name: "Branch", value: input.branch },
    { name: "Pull request", value: pullRequest?.url ?? "none yet" },
    { name: "Attempts", value: String(counters.attempts) },
    {
      name: "Cost",
      value: renderCostTotal(
        counters.attempts === counters.unknownCostAttempts
          ? null
          : counters.knownCostUsd,
        counters.unknownCostAttempts,
        false,
      ),
    },
    {
      name: "Updated (UTC)",
      value: `${input.at.slice(0, 10)} ${input.at.slice(11, 16)}`,
    },
  ];
  return {
    title: `winch state of item ${input.item.ref}`,
    fields,
    sections: [],
  };
}

export function openedEvent(
  item: Item,
  url: string,
  branch: string,
): EventContent {
  return {
    kind: "pull-request-opened",
    title: item.title,
    fields: [
      { name: "Pull request", value: url },
      { name: "Branch", value: branch },
    ],
    sections: [],
  };
}
