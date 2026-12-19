// `winch close`: what is left to do once an item's pull request was merged, without a model. It
// can be run again at any time: the mark it pushes first, a ref on origin, holds the identifier
// by which every later call finds what an earlier one wrote. docs/architecture.md, "The close
// step", has the order and its reasons.

import { randomUUID } from "node:crypto";
import { defaultBranch } from "./binding.ts";
import { renderMarkdown } from "./content/markdown.ts";
import type { CommentContent, Field } from "./content/model.ts";
import { type Env, fileAt, gitOrFail, repositoryRoot } from "./git.ts";
import {
  type Check,
  COMMIT,
  type CodeHost,
  type PullRequestComment,
} from "./host/contract.ts";
import { BRANCH_PREFIX, folderAt, ITEMS_DIR, safeRef } from "./item-branch.ts";
import {
  parseRecord,
  RECORD_FILE,
  type RecordedPullRequest,
} from "./record.ts";
import { type LoadedSetup, loadSetupFromRemote } from "./setup.ts";
import {
  defaultHost,
  defaultTracker,
  type StepContext,
  type StepIo,
} from "./step.ts";
import {
  type EventContent,
  type Item,
  isEventText,
  sameActor,
} from "./tracker/contract.ts";

const PREFIX = "winch close";

/** Outside `refs/heads/`: no deletion of a branch takes a mark, and a push of one starts no workflow. */
const MARKS = "refs/winch/closed/";
const MARK_FILE = "closed.json";
const MARK_FORMAT = "winch-closed-item";
const MARK_VERSION = 1;

/**
 * The call did not fail and something is not finished (the checks, another call at work, or
 * winch's own comment not listed yet): a later call goes on. The same code as a run that another start goes on with (src/stop.ts).
 */
export const AGAIN_EXIT = 3;

/**
 * How long after the mark a required check that has not reported at all is waited for. A job that
 * needs others reports only once they ended, so this is longer than a usual run of the checks;
 * and it is half of the hour a job on CI and its token have, so a loop of calls in one job sees
 * its end.
 */
export const ABSENT_WINDOW_MS = 30 * 60_000;

/** The clocks of this machine and of the tracker may differ; the identifier decides, not the time. */
const CLOCK_MARGIN_MS = 24 * 60 * 60_000;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** That an item was closed by a merge: pushed once, before anything else is written. */
export interface ClosedMark {
  item: string;
  pullRequest: { id: string; url: string };
  mergeCommit: string;
  /** The attempt every call for this merge shares, in each text winch writes for it. */
  attempt: string;
  /** When the first call made it, ISO 8601. */
  at: string;
  /** Who set the item's `run` signal, when the tracker named anyone then. */
  startedBy: string | null;
}

/** A mark as origin holds it; `mark` is null when what the ref holds is not one winch wrote. */
export interface FoundMark {
  ref: string;
  mark: ClosedMark | null;
}

/**
 * The ref of an item's mark. A reference is opaque, so every byte but ASCII letters, digits, `-`
 * and `_` is written as `%` and two hexadecimal digits: one part of a name git takes, another for
 * each reference.
 */
export function markRef(item: string): string {
  const name = Array.from(Buffer.from(item, "utf8"), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9_-]/.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
  return `${MARKS}${name}`;
}

/**
 * The item's mark on origin, or null when there is none. Throws when origin does not answer:
 * only a mark that is there and cannot be read comes back as one.
 */
export function readMark(
  repoDir: string,
  item: string,
  env: Env,
): FoundMark | null {
  const ref = markRef(item);
  const listed = gitOrFail(
    repoDir,
    ["ls-remote", "origin", ref],
    `cannot ask origin whether item ${item} was closed by a merge`,
    env,
  );
  // ls-remote also lists a longer name that ends in this one.
  const commit = listed
    .split("\n")
    .map((line) => line.split("\t"))
    .find(([, name]) => name === ref)?.[0];
  if (commit === undefined) return null;
  gitOrFail(
    repoDir,
    ["fetch", "--quiet", "--no-tags", "origin", ref],
    `cannot fetch ${ref} from origin`,
    env,
  );
  try {
    const entry = fileAt(repoDir, commit, MARK_FILE, env);
    if (entry.kind !== "file") return { ref, mark: null };
    const mark = parseMark(entry.content.toString("utf8"));
    return { ref, mark: mark?.item === item ? mark : null };
  } catch {
    return { ref, mark: null };
  }
}

function parseMark(text: string): ClosedMark | null {
  const data = JSON.parse(text) as Record<string, unknown> | null;
  const pull = data?.pullRequest as Record<string, unknown> | null | undefined;
  if (
    data?.format !== MARK_FORMAT ||
    data.version !== MARK_VERSION ||
    typeof data.item !== "string" ||
    typeof pull?.id !== "string" ||
    typeof pull.url !== "string" ||
    typeof data.mergeCommit !== "string" ||
    typeof data.attempt !== "string" ||
    !UUID.test(data.attempt) ||
    typeof data.at !== "string" ||
    Number.isNaN(Date.parse(data.at)) ||
    (data.startedBy !== null && typeof data.startedBy !== "string")
  ) {
    return null;
  }
  return {
    item: data.item,
    pullRequest: { id: pull.id, url: pull.url },
    mergeCommit: data.mergeCommit,
    attempt: data.attempt,
    at: data.at,
    startedBy: data.startedBy,
  };
}

/**
 * Pushes the mark, never with force: its commit has no parent, so origin refuses it when the ref
 * is there already, and the first of two calls at once wins. The attempt in it makes each commit
 * another one, so the second push is never taken for a repetition of the first. Moves no branch and no working tree.
 */
export function pushMark(repoDir: string, mark: ClosedMark, env: Env): void {
  const text = `${JSON.stringify({ format: MARK_FORMAT, version: MARK_VERSION, ...mark }, null, 2)}\n`;
  const what = `cannot make the mark of item ${mark.item}`;
  const blob = gitOrFail(
    repoDir,
    ["hash-object", "-w", "--no-filters", "--stdin"],
    what,
    env,
    text,
  );
  const tree = gitOrFail(
    repoDir,
    ["mktree"],
    what,
    env,
    `100644 blob ${blob}\t${MARK_FILE}\n`,
  );
  const commit = gitOrFail(
    repoDir,
    ["commit-tree", tree, "-m", `Item ${mark.item} was closed by a merge`],
    what,
    env,
  );
  gitOrFail(
    repoDir,
    ["push", "--quiet", "origin", `${commit}:${markRef(mark.item)}`],
    `cannot push the mark of item ${mark.item} to origin`,
    env,
  );
}

/** `winch close <item-ref>`. Returns the exit code. */
export async function closeItem(
  ref: string,
  io: StepIo,
  context: StepContext,
): Promise<number> {
  try {
    return await close(ref, io, context);
  } catch (error) {
    io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
    return 1;
  }
}

async function close(
  ref: string,
  io: StepIo,
  context: StepContext,
): Promise<number> {
  const { env } = context;
  const now = context.now ?? (() => new Date());
  const repoDir = repositoryRoot(context.cwd, env);
  const loaded = loadSetupFromRemote(repoDir, { env });
  const tracker = (context.tracker ?? defaultTracker(context))(loaded, repoDir);
  const host = (context.host ?? defaultHost(context))(loaded, repoDir);
  const item = await tracker.read(ref);
  const pullRequest = recordedPullRequest(repoDir, item, loaded, env);
  const { url } = pullRequest;
  const state = await host.pullRequestState(pullRequest.id);
  if (state.status === "open") {
    throw new Error(
      `${url} is open: item ${item.ref} is closed after the merge, and nothing was changed`,
    );
  }
  if (state.status === "closed") {
    io.stderr(
      `${PREFIX}: ${url} was closed without a merge, so item ${item.ref} stays as it is and nothing was changed\n`,
    );
    return 0;
  }
  const base = defaultBranch(loaded);
  if (state.fromFork || state.base !== base) {
    throw new Error(
      `${url} ${state.fromFork ? "comes from a fork" : `was merged into ${JSON.stringify(state.base)}, not into the default branch ${base}`}, so its merge does not close item ${item.ref}; nothing was changed`,
    );
  }
  const { mergeCommit } = state;
  if (mergeCommit === null || !COMMIT.test(mergeCommit)) {
    throw new Error(
      `the code host names no merge commit of ${url}; nothing was changed`,
    );
  }

  const found = readMark(repoDir, item.ref, env);
  const mark = found === null ? null : usable(found, pullRequest, mergeCommit);
  const of =
    mark ??
    ({
      item: item.ref,
      pullRequest: { id: pullRequest.id, url },
      mergeCommit,
      attempt: randomUUID(),
      at: now().toISOString(),
      // Read while the item may still be open: the tracker names nobody for a closed one.
      startedBy: (await tracker.signalOrigin(item.ref, "run"))?.actor ?? null,
    } satisfies ClosedMark);
  if (mark === null) {
    try {
      pushMark(repoDir, of, env);
    } catch (error) {
      const other = markAfter(repoDir, item.ref, env);
      if (other === null) throw error;
      usable(other, pullRequest, mergeCommit);
      // Not gone on with here: two calls at once would each write the comment neither finds yet.
      io.stderr(
        `${PREFIX}: item ${item.ref} is already closed by another call, whose mark ${other.ref} reached origin first; this one wrote nothing. Run winch close ${item.ref} again later: it adds what that call did not finish\n`,
      );
      return AGAIN_EXIT;
    }
  }

  const known = mark === null ? null : await findTrace(host, of);
  let traceId = known?.id;
  if (traceId === undefined) {
    await tracker.linkPullRequest(item.ref, { url });
    const closed = await tracker.closeIfOpen(item.ref);
    await tracker.clearSignal(item.ref, "needs-human");
    // Last, so that a comment that is there says that all before it was done: a later call then
    // leaves the item alone, whatever a person did to it since.
    traceId = await host.writeComment(pullRequest.id, traceContent(of), null);
    io.stdout(
      `Close: item ${item.ref} ${closed === "closed" ? "closed" : "was closed already"}, after the merge of ${url} as ${mergeCommit}\n`,
    );
  } else {
    io.stdout(
      `Close: item ${item.ref} was closed by an earlier call, after the merge of ${url} as ${mergeCommit}; it is left as it is\n`,
    );
  }

  const tested = await testedTree(
    host,
    pullRequest.id,
    state.head,
    base,
    mergeCommit,
    repoDir,
    env,
  );
  if (tested.no !== null) {
    io.stdout(
      `Close: the checks of ${mergeCommit} are waited for: ${tested.no}\n`,
    );
  }
  const listed = await host.requiredChecks(pullRequest.id, mergeCommit);
  const red = listed.filter((check) => check.conclusion === "failure");
  if (red.length > 0) {
    const failed = red.map((check) => check.name).join(", ");
    const trace = known ?? (await writtenComment(host, of, traceId));
    if (trace === null) {
      io.stderr(
        `${PREFIX}: ${failed} did not pass on ${mergeCommit}, and the code host does not list winch's own comment on ${url} yet, so winch cannot tell yet whether it opened a bug already; nothing more was written. Run winch close ${item.ref} again later: once the comment is listed, it reports the check\n`,
      );
      return AGAIN_EXIT;
    }
    const writer = trace.author;
    if (writer === null) {
      throw new Error(
        `${failed} did not pass on ${mergeCommit}, and no account is named for winch's comment on ${url}, so winch cannot tell whether it opened a bug already; nothing more was written. Calling again does not help: a person has to report it`,
      );
    }
    const bug = await tracker.openItem(
      { title: bugTitle(of), description: bugText(of, base, red), bug: true },
      { key: of.attempt, since: searchFrom(of), by: writer },
    );
    const comments = await tracker.commentsSince(item.ref, searchFrom(of), []);
    const told = comments.some(
      (comment) =>
        comment.actor !== null &&
        sameActor(comment.actor, writer) &&
        isEventText(comment.text, "default-branch-red") &&
        comment.text.includes(of.attempt),
    );
    if (!told) await tracker.postEvent(item.ref, redEvent(item, of, red, bug));
    io.stderr(
      `${PREFIX}: ${base} is red after the merge of ${url}: ${failed} did not pass on ${mergeCommit}; item ${bug} reports it\n`,
    );
    return 0;
  }

  if (tested.no === null) {
    io.stdout(
      `Close: ${mergeCommit} holds the tree of ${state.head}, on which the required checks passed (${tested.names.join(", ")}); the checks of the merge commit are not waited for\n`,
    );
    return 0;
  }

  const running = listed
    .filter((check) => check.conclusion === "pending")
    .map((check) => check.name);
  const reported = new Set(listed.map((check) => check.name));
  const absent = (await host.requiredChecks(pullRequest.id, state.head))
    .map((check) => check.name)
    .filter((name) => !reported.has(name));
  const waited = now().getTime() - Date.parse(of.at) >= ABSENT_WINDOW_MS;
  if (running.length > 0 || (absent.length > 0 && !waited)) {
    const open = [
      ...running.map((name) => `${name} is still running`),
      ...absent.map((name) => `${name} has not reported`),
    ];
    io.stderr(
      `${PREFIX}: the required checks of ${mergeCommit} are not finished: ${open.join("; ")}. Everything else is done; run winch close ${item.ref} again later\n`,
    );
    return AGAIN_EXIT;
  }
  if (absent.length > 0) {
    io.stderr(
      `${PREFIX}: not checked on ${mergeCommit}: ${absent.join(", ")}, required on the pull request, did not report there within ${ABSENT_WINDOW_MS / 60_000} minutes; it may run on pull requests only, and winch waits no longer\n`,
    );
  }
  io.stdout(
    `Close: ${reported.size === 0 ? "no required check reported" : "no required check failed"} on ${mergeCommit}\n`,
  );
  return 0;
}

const GIT_CONTEXT = "git failed";

/** The first line of a reason, without the context `gitOrFail` put before it. */
function firstReason(error: unknown): string {
  const message = (error as Error).message ?? String(error);
  const reason = message.startsWith(`${GIT_CONTEXT}: `)
    ? message.slice(GIT_CONTEXT.length + 2)
    : message;
  return reason.split("\n")[0] ?? reason;
}

/**
 * Whether the merge brought the tree the checks ran on (#187): each check the rules require, and
 * each the host lists, passed on the head, and the merge commit holds the head's tree. Then the
 * names that passed; else the reason it does not, never an error: the checks of the merge commit
 * are then waited for. The head and the merge commit are fetched from origin by hash.
 */
async function testedTree(
  host: CodeHost,
  pullRequestId: string,
  head: string,
  base: string,
  mergeCommit: string,
  repoDir: string,
  env: Env,
): Promise<{ no: string } | { no: null; names: string[] }> {
  let required: string[];
  let reported: Check[];
  try {
    required = await host.requiredCheckNames(base);
    reported = await host.requiredChecks(pullRequestId, head);
  } catch (error) {
    return {
      no: `the checks of the head cannot be read: ${firstReason(error)}`,
    };
  }
  const byName = new Map(reported.map((check) => [check.name, check]));
  const names = [...new Set([...required, ...byName.keys()])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (names.length === 0) return { no: "no check is required" };
  for (const name of names) {
    const check = byName.get(name);
    if (check === undefined) {
      return { no: `${name} has not reported on the head ${head}` };
    }
    if (check.conclusion !== "success") {
      return { no: `${name} did not pass on the head ${head}` };
    }
  }
  try {
    const commits = head === mergeCommit ? [head] : [head, mergeCommit];
    gitOrFail(
      repoDir,
      ["fetch", "--quiet", "--no-tags", "origin", ...commits],
      GIT_CONTEXT,
      env,
    );
    const trees = commits.map((commit) =>
      gitOrFail(
        repoDir,
        ["rev-parse", "--verify", `${commit}^{tree}`],
        GIT_CONTEXT,
        env,
      ).trim(),
    );
    if (trees.some((tree) => tree !== trees[0])) {
      return {
        no: `its tree is not the tree of the head ${head}, which the checks ran on`,
      };
    }
  } catch (error) {
    return { no: `the trees cannot be compared: ${firstReason(error)}` };
  }
  return { no: null, names };
}

/** The mark after a push of one failed; null also when origin does not answer, as for the push. */
function markAfter(repoDir: string, item: string, env: Env): FoundMark | null {
  try {
    return readMark(repoDir, item, env);
  } catch {
    return null;
  }
}

/**
 * The pull request the item's record names: the record on the item branch on origin, and only
 * when origin has no such branch (deleted at the merge) the one the merge brought onto the
 * default branch. A branch without a pull request is an item under way, whose folder on the
 * default branch is an earlier one. The branches of this clone are not looked at: what they hold
 * is not what was merged.
 */
export function recordedPullRequest(
  repoDir: string,
  item: Item,
  loaded: LoadedSetup,
  env: Env,
): RecordedPullRequest {
  const none = (why: string) =>
    new Error(
      `no pull request of item ${item.ref} is known: ${why}; nothing was changed`,
    );
  const branch = branchOnOrigin(repoDir, item, env);
  const commit = branch?.commit ?? loaded.commit;
  const where = branch?.name ?? loaded.ref;
  const folder = folderAt(repoDir, commit, safeRef(item.ref), item, env);
  if (folder === null) {
    throw none(`${where} has no folder of the item in ${ITEMS_DIR}`);
  }
  const path = `${ITEMS_DIR}/${folder}/${RECORD_FILE}`;
  const entry = fileAt(repoDir, commit, path, env);
  if (entry.kind !== "file") {
    throw none(`${path} on ${where} is not a file`);
  }
  const record = parseRecord(entry.content.toString("utf8"));
  if (record.item !== item.ref) {
    throw none(`${path} on ${where} belongs to item ${record.item}`);
  }
  if (record.pullRequest === null) {
    throw none(`${path} on ${where} names none`);
  }
  return record.pullRequest;
}

/** The item's branch on origin with its commit, fetched; null when origin has none. */
function branchOnOrigin(
  repoDir: string,
  item: Item,
  env: Env,
): { name: string; commit: string } | null {
  const prefix = `refs/heads/${BRANCH_PREFIX}${safeRef(item.ref)}-`;
  const found = gitOrFail(
    repoDir,
    ["ls-remote", "--heads", "origin", `${prefix}*`],
    `cannot ask origin for the branch of item ${item.ref}`,
    env,
  )
    .split("\n")
    .map((line) => line.split("\t")[1] ?? "")
    .filter(
      (ref) =>
        ref.startsWith(prefix) && !ref.slice(prefix.length).includes("/"),
    )
    .map((ref) => ref.slice("refs/heads/".length));
  const [branch, ...more] = found;
  if (branch === undefined) return null;
  if (more.length > 0) {
    throw new Error(
      `origin has more than one branch for item ${item.ref}: ${found.join(", ")}; nothing was changed`,
    );
  }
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
  // What was fetched, not what was listed: the branch can move in between.
  const commit = gitOrFail(
    repoDir,
    ["rev-parse", "--verify", `${tracking}^{commit}`],
    `cannot resolve origin/${branch} after fetching it`,
    env,
  );
  return { name: branch, commit };
}

/** The mark, when it is of this merge; another one is never written over. */
function usable(
  found: FoundMark,
  pullRequest: RecordedPullRequest,
  mergeCommit: string,
) {
  const { url, id } = pullRequest;
  const { mark, ref } = found;
  if (mark === null) {
    throw new Error(
      `${ref} on origin is there and holds no mark winch can read; look at it and delete it (git push origin --delete ${ref}) to have it written anew; nothing was changed`,
    );
  }
  if (
    mark.pullRequest.url !== url ||
    mark.pullRequest.id !== id ||
    mark.mergeCommit !== mergeCommit
  ) {
    throw new Error(
      `${ref} on origin is the mark of another merge (pull request ${mark.pullRequest.id}, ${mark.pullRequest.url}, as ${mark.mergeCommit}), not of pull request ${id}, ${url}, as ${mergeCommit}; nothing was changed`,
    );
  }
  return mark;
}

function searchFrom(mark: ClosedMark): string {
  return new Date(Date.parse(mark.at) - CLOCK_MARGIN_MS).toISOString();
}

/**
 * winch's comment for this merge on the pull request: the oldest in the form winch gives it, the
 * title line and the field with the attempt. The attempt alone proves nothing: the mark on origin
 * shows it to whoever can read there, before winch has written this comment.
 */
async function findTrace(
  host: CodeHost,
  mark: ClosedMark,
): Promise<PullRequestComment | null> {
  const [title, ...rest] = renderMarkdown(traceContent(mark)).split("\n");
  const attempt = rest.find((line) => line.includes(mark.attempt));
  const comments = await host.commentsSince(
    mark.pullRequest.id,
    searchFrom(mark),
  );
  return (
    comments.find((comment) => {
      const [first, ...lines] = comment.text.split(/\r?\n/);
      return first === title && lines.some((line) => line === attempt);
    }) ?? null
  );
}

/**
 * The comment this call has just written, by the identifier the host gave for it; null when the
 * host does not list it yet, which a later call may find changed. One that is listed without an
 * author stays so.
 */
async function writtenComment(
  host: CodeHost,
  mark: ClosedMark,
  commentId: string,
): Promise<PullRequestComment | null> {
  const comments = await host.commentsSince(
    mark.pullRequest.id,
    searchFrom(mark),
  );
  return comments.find((comment) => comment.id === commentId) ?? null;
}

function mergeFields(mark: ClosedMark): Field[] {
  return [
    { name: "Pull request", value: mark.pullRequest.url },
    { name: "Merge commit", value: mark.mergeCommit },
    { name: "Attempt", value: mark.attempt },
  ];
}

function traceContent(mark: ClosedMark): CommentContent {
  return {
    title: `Item ${mark.item} is closed after the merge`,
    fields: [
      { name: "Merge commit", value: mark.mergeCommit },
      { name: "Attempt", value: mark.attempt },
      { name: "Mark", value: `${markRef(mark.item)} on origin` },
    ],
    sections: [],
  };
}

function bugTitle(mark: ClosedMark): string {
  return `Bug: the default branch is red after the merge of item ${mark.item}`;
}

function bugText(
  mark: ClosedMark,
  base: string,
  red: readonly Check[],
): string {
  const text = renderMarkdown({
    title: "The default branch is red",
    fields: [
      { name: "Branch", value: base },
      { name: "Item", value: mark.item },
      ...mergeFields(mark),
    ],
    sections: [
      { heading: "Required checks that did not pass", lines: red.map(shown) },
    ],
  });
  // The renderer shows a URL as text, which nobody can click; these two kinds a person opens.
  const links = [
    ["Pull request", mark.pullRequest.url],
    ...red.map((check, i) => [`Check ${i + 1}`, check.link ?? ""]),
  ].flatMap(([name, url = ""]) =>
    PLAIN_URL.test(url) ? [`- ${name}: <${url}>`] : [],
  );
  return links.length === 0
    ? text
    : `${text}\n#### Links\n\n${links.join("\n")}\n`;
}

/** What can stand between `<` and `>` as a link: nothing that ends it or opens anything else. */
const PLAIN_URL =
  /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[\w.~:/?#[\]@!$&'()*+,;=%-]*$/;

function shown(check: Check): string {
  return `${check.name}: ${check.link ?? "the code host gives no link"}`;
}

function redEvent(
  item: Item,
  mark: ClosedMark,
  red: readonly Check[],
  bug: string,
): EventContent {
  return {
    kind: "default-branch-red",
    title: item.title,
    fields: [{ name: "Bug", value: `item ${bug}` }, ...mergeFields(mark)],
    sections: [
      { heading: "What did not pass", lines: red.map(shown) },
      {
        heading: "Who it goes to",
        lines: [
          mark.startedBy === null
            ? "Whoever started the run. The tracker names nobody: it names who set the run signal only while the item is open."
            : `${mark.startedBy}, who started the run.`,
        ],
      },
    ],
  };
}
