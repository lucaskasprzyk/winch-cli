// The code review on CI (#67): what the reviewer is given instead of a shell, the guard that
// decides whether a verdict may be published as a native review of the pull request, its
// publishing under the reviewer's identity, and the verdict the run reads back from the pull
// request (docs/architecture.md, "The binding review on CI").

import { isUtf8 } from "node:buffer";
import { resolve } from "node:path";
import { ANSWERS_FILE } from "./answers.ts";
import { readBlock } from "./block.ts";
import { reservedPlace } from "./boundary.ts";
import { placeFromEnv } from "./check.ts";
import { OUTPUT_KEPT } from "./checks.ts";
import { readRegularFile } from "./files.ts";
import { FIX_ORDERS_FILE } from "./fix-order.ts";
import {
  type Env,
  fileAt,
  GitError,
  gitOrFail,
  repositoryRoot,
  runGit,
} from "./git.ts";
import type { CodeHost, PullRequestState, Review } from "./host/contract.ts";
import { findItemBranch } from "./item-branch.ts";
import {
  machinePaths,
  type Relative,
  relativeBytes,
  replaceMachinePaths,
} from "./machine-paths.ts";
import {
  parseRecord,
  RECORD_FILE,
  type RecordedPullRequest,
} from "./record.ts";
import { bindingContent, reviewFacts } from "./review.ts";
import {
  bindingReview,
  type LoadedSetup,
  loadSetupFromRemote,
} from "./setup.ts";
import type { Verdict } from "./steps.ts";

/**
 * `required-checks.txt`: each required check of the pull request as it reported on `commit`,
 * with its conclusion, its link and, for one that failed, the end of its log. What a reviewer
 * on CI has as what was run: no code of the change runs in its job.
 */
export async function requiredChecksText(
  host: Pick<CodeHost, "requiredChecks" | "checkLog">,
  pullRequest: Pick<RecordedPullRequest, "id" | "url">,
  commit: string,
): Promise<Buffer> {
  const checks = await host.requiredChecks(pullRequest.id, commit);
  const lines = [
    `winch: the required checks of ${pullRequest.url} on ${commit}, the commit this review judges, as the code host reported them when the review started. winch ran no command for them.`,
    checks.length === 0
      ? "winch: no required check has reported on this commit. That is not green: a check that has not reported is not listed."
      : `winch: ${checks.length} required ${checks.length === 1 ? "check" : "checks"}; a check still running is pending, not green.`,
  ];
  for (const check of checks) {
    lines.push(
      "",
      `## ${check.name}`,
      "",
      `Conclusion: ${check.conclusion}`,
      `Link: ${check.link ?? "none given by the host"}`,
    );
    if (check.conclusion !== "failure") continue;
    const log = await host.checkLog(
      pullRequest.id,
      commit,
      check.name,
      OUTPUT_KEPT,
    );
    if (log === null) {
      lines.push("Log: the host keeps none for this check.");
      continue;
    }
    const fence = fenceFor(log.text);
    lines.push(
      log.cut
        ? `Log: the last ${OUTPUT_KEPT} bytes of the run's log; what came before is cut.`
        : "Log: the whole log of the run.",
      "",
      fence,
      log.text.replace(/\n$/, ""),
      fence,
    );
  }
  return Buffer.from(`${lines.join("\n")}\n`);
}

/** A fence of tildes longer than any run of tildes in `text`, so the text cannot close it. */
function fenceFor(text: string): string {
  const longest = Math.max(
    0,
    ...Array.from(text.matchAll(/~+/g), (match) => match[0].length),
  );
  return "~".repeat(Math.max(3, longest + 1));
}

const PREFIX = "winch publish-review";

export interface PublishIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface PublishContext {
  cwd: string;
  env: Env;
  /** Builds the code host, acting as the reviewer's identity; defaults to GitHub for origin. */
  host: (loaded: LoadedSetup, repoDir: string) => CodeHost;
}

/** A refusal of the publishing: said on stderr, nothing published. */
class Refusal extends Error {}

/** The review `winch publish-review` was handed, as winch stamped and checked it. */
interface HandedReview {
  verdict: Verdict;
  round: number;
  /** The commit the review judged, from winch's block. */
  commit: string;
  content: Buffer;
}

/** What the guard found: the pull request, its head and the item's place on the branch. */
export interface Guarded {
  pullRequest: RecordedPullRequest;
  branch: string;
  itemDir: string;
  head: string;
  /** The default branch, by name. */
  base: string;
}

/**
 * `winch publish-review <item-ref> <review-file>`: publishes the verdict of the review the review
 * job left, as a native review of the item's pull request under the identity of the host's token,
 * after the guard (`guardReview`); an approval whose pull request changed while it was published
 * is dismissed again. Returns the exit code: 0 only when the review stands on the head it was
 * published on.
 */
export async function publishReview(
  ref: string,
  file: string,
  io: PublishIo,
  context: PublishContext,
): Promise<number> {
  try {
    return await publish(ref, file, io, context);
  } catch (error) {
    io.stderr(
      `${PREFIX}: ${(error as Error).message}${error instanceof Refusal ? "" : "; nothing was published"}\n`,
    );
    return 1;
  }
}

async function publish(
  ref: string,
  file: string,
  io: PublishIo,
  context: PublishContext,
): Promise<number> {
  const { env } = context;
  if (placeFromEnv(env) !== "ci") {
    throw new Refusal(
      "a review of a local run is advisory, and winch publishes a binding review only on CI (GITHUB_ACTIONS or CI set); nothing was published",
    );
  }
  const repoDir = repositoryRoot(context.cwd, env);
  const loaded = loadSetupFromRemote(repoDir, { env });
  const identity = loaded.setup.reviewer.identity;
  if (!bindingReview(loaded.setup, "ci") || identity === null) {
    throw new Refusal(
      `reviewer.weight.ci in .winch/setup.yaml on ${loaded.ref} at ${loaded.commit} is not binding, so the review on CI is advisory and nothing is published as a native review`,
    );
  }
  const paths = machinePaths(repoDir, context.cwd, env);
  const review = handedReview(resolve(context.cwd, file), (text) =>
    replaceMachinePaths(text, paths),
  );
  const host = context.host(loaded, repoDir);
  const guarded = await guardReview(ref, review, {
    repoDir,
    env,
    loaded,
    host,
  });
  const { pullRequest, head } = guarded;
  const body = bindingContent(
    {
      item: ref,
      round: review.round,
      verdict: review.verdict,
      commit: review.commit,
      review: review.content,
      path: `${guarded.itemDir}/review.md`,
      whole:
        review.verdict === "approve"
          ? "the review.md the review job handed over; winch commits nothing after an approve"
          : `${guarded.itemDir}/review.md on ${guarded.branch} at ${head}`,
      identity,
      head,
    },
    (content) => host.commentFits(content),
  );
  const published = await host.submitReview(
    pullRequest.id,
    head,
    review.verdict,
    body,
  );
  const after = await changedAfter(host, guarded);
  const wrongAuthor =
    published.author.toLowerCase() !== identity.toLowerCase()
      ? `it was published under ${published.author}, not under reviewer.identity ${identity}: the host's token is not the reviewer's`
      : null;
  if (wrongAuthor === null && after === null) {
    io.stdout(
      `Published: ${review.verdict} of review round ${review.round} on ${head} of ${pullRequest.url}, as ${published.author}\n`,
    );
    return 0;
  }
  const why = [wrongAuthor, after?.said].filter((x) => x !== null).join("; ");
  if (review.verdict === "request-changes" && wrongAuthor === null) {
    io.stderr(
      `${PREFIX}: after the review was published, ${why}; the request for changes on ${head} stays, since it only holds the merge back\n`,
    );
    return 1;
  }
  return await takeBack(host, guarded, published, why, after, io);
}

/**
 * Takes back a review that must not stand: an approval whose pull request changed while it was
 * published, or a review under another identity than the reviewer's. The message on the host
 * names no text the pull request's author chose (a branch name may hold `@name`).
 */
async function takeBack(
  host: CodeHost,
  guarded: Guarded,
  published: Review,
  why: string,
  after: { kind: string } | null,
  io: PublishIo,
): Promise<number> {
  const said = `after the ${published.verdict} on ${guarded.head} was published, ${why}`;
  try {
    const dismissed = await host.dismissVerdict(
      guarded.pullRequest.id,
      guarded.head,
      published.author,
      `winch took this review on ${guarded.head} back: ${after?.kind ?? "it was published under another identity than the setup's reviewer"}.`,
    );
    io.stderr(
      `${PREFIX}: ${said}; ${dismissed === null ? "it no longer stands" : "winch dismissed it"}\n`,
    );
  } catch (error) {
    io.stderr(
      `${PREFIX}: ${said}; dismissing it failed (${(error as Error).message}), so it may still stand: dismiss the review of ${published.author} on ${guarded.head} by hand on ${guarded.pullRequest.url}\n`,
    );
  }
  return 1;
}

/** What changed on the pull request since the guard, or null when nothing did. */
async function changedAfter(
  host: CodeHost,
  guarded: Guarded,
): Promise<{ said: string; kind: string } | null> {
  try {
    const state = await host.pullRequestState(guarded.pullRequest.id);
    if (state.head !== guarded.head) {
      return {
        said: `the head of ${guarded.pullRequest.url} is ${state.head}, not ${guarded.head}`,
        kind: "its head moved while it was published",
      };
    }
    if (state.status !== "open") {
      return {
        said: `${guarded.pullRequest.url} is ${state.status}`,
        kind: "the pull request was no longer open",
      };
    }
    if (state.base !== guarded.base) {
      return {
        said: `${guarded.pullRequest.url} targets ${JSON.stringify(state.base)}, not the default branch ${guarded.base}`,
        kind: "the pull request no longer targets the default branch",
      };
    }
    return null;
  } catch (error) {
    return {
      said: `the pull request could not be read again (${(error as Error).message})`,
      kind: "the pull request could not be read again after it was published",
    };
  }
}

/** The review file the review job left: a regular file, UTF-8, stamped by winch, with a verdict. */
function handedReview(path: string, relative: Relative): HandedReview {
  let read: ReturnType<typeof readRegularFile>;
  try {
    read = readRegularFile(path);
  } catch (error) {
    throw new Refusal(
      `the review file ${path} cannot be read: ${(error as Error).message}`,
    );
  }
  if ("problem" in read) {
    throw new Refusal(
      `the review file ${path} is ${read.problem === "link" ? "a symbolic link, which winch does not follow" : "not a regular file"}`,
    );
  }
  const content = relativeBytes(read.content, relative);
  const judged = judgedBy(content);
  if (judged === null) {
    throw new Refusal(
      `${path} is not a review.md winch stamped and checked: it needs winch's block with the commit reviewed and the round, and one verdict its findings agree with`,
    );
  }
  return { ...judged, content };
}

/**
 * What a `review.md` judged: the commit of winch's block, the round and the verdict its findings
 * agree with; null when it lacks any of them.
 */
export function judgedBy(
  content: Buffer,
): { verdict: Verdict; round: number; commit: string } | null {
  const facts = reviewFacts(content);
  const commit = isUtf8(content)
    ? readBlock(content.toString("utf8"))?.get("commit")
    : undefined;
  if (
    facts.verdict === undefined ||
    facts.round === undefined ||
    commit == null
  ) {
    return null;
  }
  return { verdict: facts.verdict, round: facts.round, commit };
}

/**
 * The guard of a binding review (#67), what `review-guard.ts` checks for this repository's
 * `review.yml`, as code of winch: the pull request of the item is open, from this repository,
 * into the default branch; its head is the tip of the item branch on origin, and it is what the
 * review judged (`codeMoved`: the commit judged, or after `request-changes` winch's own commits
 * of its own files on it); and an approval changes no reserved place outside the item's own
 * folder. A refusal throws and nothing is sent.
 */
export async function guardReview(
  ref: string,
  review: { verdict: Verdict; commit: string },
  at: { repoDir: string; env: Env; loaded: LoadedSetup; host: CodeHost },
): Promise<Guarded> {
  const { repoDir, env, loaded, host } = at;
  const found = findItemBranch(repoDir, { ref, title: "" }, loaded.commit, env);
  const tip = found.remoteTip;
  if (tip === null) {
    throw new Refusal(`origin has no branch for item ${ref}`);
  }
  const recordEntry = fileAt(
    repoDir,
    tip,
    `${found.folder}/${RECORD_FILE}`,
    env,
  );
  if (recordEntry.kind !== "file") {
    throw new Refusal(
      `${found.folder}/${RECORD_FILE} on ${found.branch} at ${tip} is not a file, so the item's pull request is not known`,
    );
  }
  const pullRequest = parseRecord(
    recordEntry.content.toString("utf8"),
  ).pullRequest;
  if (pullRequest === null) {
    throw new Refusal(
      `the record of item ${ref} on ${found.branch} at ${tip} holds no pull request`,
    );
  }
  const base = defaultBranch(loaded);
  const state = await host.pullRequestState(pullRequest.id);
  const refused = pullRequestRefusal(state, pullRequest.url, base);
  if (refused !== null) throw new Refusal(refused);
  if (state.head !== tip) {
    throw new Refusal(
      `the head of ${pullRequest.url} is ${state.head}, not the tip ${tip} of ${found.branch} that winch fetched: the head moved, so the review is not published`,
    );
  }
  const moved = codeMoved(
    repoDir,
    { commit: review.commit, verdict: review.verdict },
    tip,
    found.folder,
    env,
  );
  if (moved !== null) {
    throw new Refusal(
      `the review judged ${review.commit}, and the head of ${pullRequest.url} is ${tip}: ${moved}; the head moved after the review, so it is not published, and the next review judges the head`,
    );
  }
  if (review.verdict === "approve") {
    const reserved = reservedChanges(
      repoDir,
      loaded.commit,
      tip,
      found.folder,
      env,
    );
    if (reserved.length > 0) {
      throw new Refusal(
        `approve refused for ${pullRequest.url}: the item's change touches places no step may change, and an approval that counts toward the merge is not given to such a change (a person reviews it): ${reserved.map((path) => JSON.stringify(path)).join(", ")}`,
      );
    }
  }
  return {
    pullRequest,
    branch: found.branch,
    itemDir: found.folder,
    head: tip,
    base,
  };
}

/** The default branch, by name, from the remote ref the setup was read from. */
export function defaultBranch(loaded: LoadedSetup): string {
  return loaded.ref.slice(loaded.ref.indexOf("/") + 1);
}

/**
 * Why no binding review can count on this pull request, or null when one can: it is open, not
 * from a fork, and into the default branch. The guard refuses such a pull request for good, so
 * the run fails on it rather than wait for a verdict that is never published (#67).
 */
export function pullRequestRefusal(
  state: Pick<PullRequestState, "status" | "fromFork" | "base">,
  url: string,
  base: string,
): string | null {
  if (state.status !== "open") return `${url} is ${state.status}, not open`;
  if (state.fromFork) {
    return `${url} comes from a fork, and winch reviews only its own item branches`;
  }
  if (state.base !== base) {
    return `${url} targets ${JSON.stringify(state.base)}, not the default branch ${base}; a review counts only on a pull request into the default branch`;
  }
  return null;
}

/**
 * Why `head` is not what the review judged, or null when it is: the commit judged itself, or,
 * after a request for changes only, a later commit whose commits since change nothing but the
 * files winch itself commits after one: `review.md`, the record, `fix-orders.md`, and
 * `answers.md`, where a `keep` to a changed description goes (#163), each at its exact path in
 * the item folder. winch commits nothing after an approve, so any commit after an approved one,
 * of `answers.md` too, is a change no review read. The guard refuses such a head
 * and the run reviews it in a new round (#67), so both ask this one function.
 */
export function codeMoved(
  repoDir: string,
  review: { commit: string; verdict: Verdict },
  head: string,
  itemDir: string,
  env: Env,
): string | null {
  const judged = review.commit;
  if (judged === head) return null;
  const ancestor = runGit(
    repoDir,
    ["merge-base", "--is-ancestor", judged, head],
    env,
  );
  if (!ancestor.ok) {
    return ancestor.status === 1
      ? "the commit reviewed is not in the history of the head"
      : "the commit reviewed is not in this clone after fetching the item branch";
  }
  const changed = changedPaths(repoDir, judged, head, env);
  const named = (paths: string[]) =>
    paths.map((path) => JSON.stringify(path)).join(", ");
  const outside = changed.filter((path) => !path.startsWith(`${itemDir}/`));
  if (outside.length > 0) {
    return `the commits since change ${named(outside)}, outside the item folder`;
  }
  if (review.verdict === "approve") {
    return "an approve counts only for the commit it judged, and winch commits nothing after one";
  }
  // A person's order of one more round (#69) is winch's commit too, of the file that holds it.
  const winchs = new Set([
    `${itemDir}/review.md`,
    `${itemDir}/${RECORD_FILE}`,
    `${itemDir}/${FIX_ORDERS_FILE}`,
    `${itemDir}/${ANSWERS_FILE}`,
  ]);
  const other = changed.filter((path) => !winchs.has(path));
  return other.length === 0
    ? null
    : `the commits since change ${named(other)}, which winch does not commit after a request for changes`;
}

/**
 * The paths the item's change (from where its branch leaves the default branch to `head`)
 * touches, outside the item's own folder, both names of a rename. The publishing guard keeps the
 * ones in a reserved place; the merge asks them of the setup's `person-merges`.
 */
export function itemChanges(
  repoDir: string,
  defaultCommit: string,
  head: string,
  itemDir: string,
  env: Env,
): string[] {
  const base = gitOrFail(
    repoDir,
    ["merge-base", defaultCommit, head],
    `cannot find where ${head} leaves the default branch`,
    env,
  ).trim();
  return changedPaths(repoDir, base, head, env).filter(
    (path) => !path.startsWith(`${itemDir}/`),
  );
}

/**
 * Whether merging `head` into the default branch adds, moves or removes a submodule, or swaps one
 * with a file: an entry with the mode `160000` before or after, between `defaultCommit` and the
 * tree `git merge-tree --write-tree` writes for the merge. That tree, not one merge base, because
 * on a criss-cross history git picks one of several bases and another one can hide the submodule.
 * It counts wherever it lies, the item's own folder included, and whatever `ignore` in
 * `.gitmodules` or git's configuration says. Throws when git cannot compare, the merge conflicts
 * or its output is not a tree.
 */
export function changesSubmodule(
  repoDir: string,
  defaultCommit: string,
  head: string,
  env: Env,
): boolean {
  const context = `cannot find where ${head} leaves the default branch`;
  const merged = runGit(
    repoDir,
    ["merge-tree", "--write-tree", defaultCommit, head],
    env,
  );
  if (merged.status === 1) {
    throw new GitError(
      `${context}: merging it into ${defaultCommit} conflicts, so there is no tree the merge would write`,
    );
  }
  if (!merged.ok) {
    const said = merged.stderr.trim().split("\n").join(" ");
    throw new GitError(
      `${context}: git merge-tree --write-tree failed (a git older than 2.38 has no --write-tree): ${said === "" ? `git exited with ${merged.status}` : said}`,
    );
  }
  const tree = merged.stdout.split("\n")[0] ?? "";
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree)) {
    throw new GitError(
      `${context}: git merge-tree --write-tree gave no tree: ${JSON.stringify(merged.stdout.slice(0, 200))}`,
    );
  }
  const fields = gitOrFail(
    repoDir,
    [
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      defaultCommit,
      tree,
      "--",
    ],
    `cannot compare ${defaultCommit} with the tree the merge of ${head} would write`,
    env,
  ).split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const modes = /^:(\d+) (\d+) /.exec(fields[i] ?? "");
    if (modes === null) {
      throw new GitError(
        `cannot compare ${defaultCommit} with the tree the merge of ${head} would write: git diff gave ${JSON.stringify(fields[i])} where an entry starts`,
      );
    }
    if (modes[1] === "160000" || modes[2] === "160000") return true;
  }
  return false;
}

/** What of the item's change lies in a reserved place, for the guard of an approve. */
function reservedChanges(
  repoDir: string,
  defaultCommit: string,
  head: string,
  itemDir: string,
  env: Env,
): string[] {
  return itemChanges(repoDir, defaultCommit, head, itemDir, env).filter(
    (path) => reservedPlace(path) !== null,
  );
}

/**
 * Every path that differs between two commits, both names of a rename apart. A submodule counts
 * whatever `ignore` in `.gitmodules` (the agent's file) or git's configuration says.
 */
function changedPaths(
  repoDir: string,
  from: string,
  to: string,
  env: Env,
): string[] {
  return gitOrFail(
    repoDir,
    [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      from,
      to,
      "--",
    ],
    `cannot compare ${from} with ${to}`,
    env,
  )
    .split("\0")
    .filter((path) => path !== "");
}
