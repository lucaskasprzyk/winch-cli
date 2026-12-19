// The end of a run whose review approved (#68): who merges the pull request. With `merge: auto` in
// the setup winch asks the host once to merge exactly the approved head, when every condition
// holds, and else says on the pull request what is missing (docs/architecture.md, "The merge after
// an approve").

import {
  changesSubmodule,
  defaultBranch,
  itemChanges,
  pullRequestRefusal,
} from "./binding.ts";
import { coveringEntry } from "./boundary.ts";
import { recordedPullRequest } from "./close.ts";
import {
  checkCompleteness,
  conditionsOf,
  sectionText,
} from "./completeness.ts";
import { renderMarkdown } from "./content/markdown.ts";
import type { CommentContent } from "./content/model.ts";
import { changedDescription, descriptionKept } from "./description-taken.ts";
import { fileAt, repositoryRoot } from "./git.ts";
import type {
  CodeHost,
  MergeAnswer,
  MergeText,
  PullRequestState,
} from "./host/contract.ts";
import type { RecordedPullRequest } from "./record.ts";
import { loadSetupFromRemote, SETUP_PATH } from "./setup.ts";
import {
  defaultHost,
  defaultTracker,
  type ItemSession,
  type StepContext,
  type StepIo,
} from "./step.ts";

const PREFIX = "winch run";

/** Before every comment: GitHub's `since` has no value for "all". */
const ALL_COMMENTS = "2000-01-01T00:00:00Z";

/** A condition of the merge that does not hold. */
export interface Missing {
  /** For the line on stdout. */
  name: string;
  /** For the comment: what is missing, and what makes it hold. */
  why: string;
}

export type MergeEnd =
  /** The pull request's head is not the approved commit any more; nothing was merged or written. */
  | { moved: string }
  /** With `--wait-checks`: only the required checks are missing and one is not finished; nothing was written. */
  | { unfinished: string }
  /** The run's exit code, and the line for stdout; null with exit 1, whose reason is on stderr. */
  | { code: number; line: string | null };

/**
 * Settles who merges the item's pull request once the review approved the commit the session is
 * at, and with `merge: auto` merges it. `binding` says whether that was a binding review on CI;
 * after an advisory one only `merge: auto` has something to say. Null when there is nothing to
 * say. Commits nothing: a commit would move the approved head.
 */
export async function settleMerge(
  session: ItemSession,
  binding: boolean,
  io: StepIo,
  waitChecks = false,
): Promise<MergeEnd | null> {
  const auto = session.loaded.setup.merge === "auto";
  const pullRequest = session.record.pullRequest;
  if ((!auto && !binding) || pullRequest === null) return null;
  try {
    return await settle(session, pullRequest, auto, binding, io, waitChecks);
  } catch (error) {
    io.stderr(
      `${PREFIX}: who merges ${pullRequest.url} is not settled: ${(error as Error).message}\n`,
    );
    return { code: 1, line: null };
  }
}

async function settle(
  session: ItemSession,
  pullRequest: RecordedPullRequest,
  auto: boolean,
  binding: boolean,
  io: StepIo,
  waitChecks: boolean,
): Promise<MergeEnd> {
  const { host } = session;
  const head = session.tip;
  const ref = session.item.ref;
  const say = (content: CommentContent) =>
    sayOnce(host, pullRequest.id, content);
  const base = defaultBranch(session.loaded);
  const look = (state: PullRequestState) =>
    endOf(state, pullRequest.url, head, base);
  const before = look(await host.pullRequestState(pullRequest.id));
  if (before !== null) return before;
  if (!auto) {
    await say(personMerges(ref, head));
    return { code: 0, line: "a person merges (merge: manual)" };
  }
  const others = [
    ...itemConditions(session),
    ...personCondition(session),
    ...(await bypassCondition(host, pullRequest.id)),
  ];
  const checks = await checksCondition(host, pullRequest.id, head, base);
  // Read again here, after the checks: a person may have edited it while they ran.
  const description = await descriptionCondition(session);
  // Last, so that nothing but the call itself comes after the verdict was read.
  const verdict = await verdictCondition(
    session,
    pullRequest.id,
    head,
    binding,
  );
  const missing = [...others, ...checks.missing, ...description, ...verdict];
  if (
    waitChecks &&
    others.length === 0 &&
    description.length === 0 &&
    verdict.length === 0 &&
    checks.waiting !== null
  ) {
    return {
      unfinished: `the required checks of ${head} are not finished: ${checks.waiting}`,
    };
  }
  if (missing.length > 0) {
    await say(notMerged(ref, head, missing));
    return {
      code: 0,
      line: `not merged: ${missing.map(({ name }) => name).join("; ")}`,
    };
  }
  let answer: MergeAnswer | { kind: "unknown"; said: string };
  try {
    answer = await host.mergePullRequest(
      pullRequest.id,
      head,
      mergeText(session.item.title, ref, head, pullRequest),
    );
  } catch (error) {
    answer = { kind: "unknown", said: (error as Error).message };
  }
  if (answer.kind === "merged") return merged(head);
  // The pull request says how it stands now: the answer of a merge that happened may be lost,
  // and somebody else may have merged or pushed meanwhile.
  let state: PullRequestState | null = null;
  try {
    state = await host.pullRequestState(pullRequest.id);
  } catch (error) {
    io.stderr(
      `${PREFIX}: ${pullRequest.url} could not be read after the merge was asked for: ${(error as Error).message}\n`,
    );
  }
  const now = state === null ? null : look(state);
  if (now !== null) return now;
  if (answer.kind === "moved") {
    const after =
      state === null
        ? "the pull request could not be read after that"
        : "the pull request showed that commit as its head after that";
    return {
      moved: `the host said that the head of ${pullRequest.url} is not ${head}, which the review approved, and ${after}; winch's request merged nothing, and the next run reads the pull request again`,
    };
  }
  if (answer.kind === "refused") {
    io.stderr(
      `${PREFIX}: the host refused to merge ${pullRequest.url}: ${answer.said}\n`,
    );
    await say(refused(ref, head));
    return { code: 0, line: `refused by the host for ${head}` };
  }
  io.stderr(
    `${PREFIX}: the host did not say whether it merged ${pullRequest.url}: ${answer.said}\n`,
  );
  await say(notKnown(ref, head));
  return { code: 0, line: `not known for ${head}; look at the pull request` };
}

/** A text that keeps a squash commit from starting no run: GitHub reads these in a commit message. */
const SKIP_MARKER = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/i;

/**
 * The title and message the merge commit gets (#176): the item's title as this start read it and
 * the pull request's number, brackets left out when the title holds a skip marker, and a message
 * of winch's own that holds no text of the item, the plan or an agent.
 */
export function mergeText(
  itemTitle: string,
  ref: string,
  head: string,
  pullRequest: RecordedPullRequest,
): MergeText {
  const title = SKIP_MARKER.test(itemTitle)
    ? itemTitle.replace(/[[\]]/g, "")
    : itemTitle;
  const number = /(\d+)\/?$/.exec(pullRequest.url)?.[1] ?? pullRequest.id;
  return {
    title: `${title} (#${number})`,
    message: `Item ${ref}, merged by winch after the approve of ${head}. The description is in the pull request: ${pullRequest.url}`,
  };
}

function merged(head: string): MergeEnd {
  return { code: 0, line: `${head} merged` };
}

/**
 * What the state of the pull request ends: a merge of the approved head is done, whoever asked
 * for it, and an approve does not count for another head. Null while the pull request is open at
 * the approved head. Throws for one that is closed, from a fork or into another branch.
 */
function endOf(
  state: PullRequestState,
  url: string,
  head: string,
  base: string,
): MergeEnd | null {
  if (mergedInto(state, base) && state.head === head) return merged(head);
  const refusal = pullRequestRefusal(state, url, base);
  if (refusal !== null) throw new Error(refusal);
  return state.head === head
    ? null
    : { moved: movedFrom(url, head, state.head) };
}

/** Whether the merge is the one that ends an item, by the same rule as `winch close`. */
export function mergedInto(state: PullRequestState, base: string): boolean {
  return state.status === "merged" && !state.fromFork && state.base === base;
}

function movedFrom(url: string, head: string, now: string): string {
  return `the head of ${url} is ${now}, not ${head}, which the review approved; nothing is merged, and the next review judges the new head`;
}

/**
 * Why a run of an item whose issue is closed has nothing left to do: the pull request of its own
 * record is merged, which on GitHub closes the item. Null when that cannot be shown, and then the
 * caller reports what it would have reported anyway.
 */
export async function mergedBefore(
  ref: string,
  context: StepContext,
): Promise<string | null> {
  try {
    const { env } = context;
    const repoDir = repositoryRoot(context.cwd, env);
    const loaded = loadSetupFromRemote(repoDir, { env });
    const tracker = (context.tracker ?? defaultTracker(context))(
      loaded,
      repoDir,
    );
    const host = (context.host ?? defaultHost(context))(loaded, repoDir);
    const item = await tracker.read(ref);
    const { id, url } = recordedPullRequest(repoDir, item, loaded, env);
    const state = await host.pullRequestState(id);
    return mergedInto(state, defaultBranch(loaded))
      ? mergedText(url, state.head)
      : null;
  } catch {
    return null;
  }
}

export function mergedText(url: string, head: string): string {
  return `its pull request ${url} is merged, with the head ${head}`;
}

/** What the item's files and signals on the approved commit leave to a person. */
function itemConditions(session: ItemSession): Missing[] {
  const { repoDir, env, tip, itemDir, record, item } = session;
  const committed = (name: string): string | null => {
    const entry = fileAt(repoDir, tip, `${itemDir}/${name}`, env);
    return entry.kind === "file" ? entry.content.toString("utf8") : null;
  };
  const plan = committed("plan.md");
  const unchecked: string[] = [];
  const open: string[] = [];
  if (plan === null) {
    unchecked.push("plan.md is not on this head, so winch cannot read it");
    open.push("plan.md is not on this head, so winch cannot read it");
  } else {
    const check = checkCompleteness(committed("requirements.md") ?? "", plan);
    const product = conditionsOf(plan, "agent-product");
    if (product.length > 0) {
      unchecked.push(
        `plan.md marks check: agent-product in ${phasesOf(product)}`,
      );
    }
    if (check.human.length > 0) {
      open.push(
        `plan.md marks check: human in ${phasesOf(check.human)}, and winch does not record that a person checked`,
      );
    }
    if (check.questions.length > 0) open.push("plan.md has open questions");
  }
  for (const { phase, commit } of record.phases) {
    if (commit === null) continue;
    const file = `phases/${phase}.md`;
    const conditions = sectionText(committed(file) ?? "", "Conditions");
    if (conditions === null || conditions.trim() === "") {
      unchecked.push(
        `${file} on this head has no "## Conditions" to read, or nothing under it`,
      );
    } else if (/\bnot\s+checked\b/i.test(conditions)) {
      unchecked.push(`${file} says "not checked" under "## Conditions"`);
    }
  }
  if (item.signals.includes("needs-human")) {
    open.push("the item carries the signal needs-human");
  }
  const missing: Missing[] = [];
  if (unchecked.length > 0) {
    missing.push({
      name: "something is not checked",
      why: `Something is not checked: ${unchecked.join("; ")}. No step of winch checks it: a person looks at it and merges.`,
    });
  }
  if (open.length > 0) {
    missing.push({
      name: "something is open for a person",
      why: `Something is open for a person: ${open.join("; ")}. A person settles it: needs-human is taken off the item; a condition a person checks is looked at, and that person merges.`,
    });
  }
  return missing;
}

/**
 * Every entry of the setup's `person-merges` that the item's change touches (a new, changed or
 * deleted file, either name of a rename, outside the item's folder), in the setup's order, an
 * entry written twice once. Throws when git cannot compare.
 * The paths are the agent's text and stay out of the comment: only the entries of the setup do.
 */
function personCondition(session: ItemSession): Missing[] {
  const { personMerges } = session.loaded.setup;
  const { repoDir, env, tip, itemDir, loaded } = session;
  const reasons: string[] = [];
  if (personMerges.length > 0) {
    const changes = itemChanges(repoDir, loaded.commit, tip, itemDir, env);
    const entries = new Set(personMerges.map(({ entry }) => entry));
    const names = [...entries].filter((entry) =>
      changes.some((path) => coveringEntry(path, [entry]) !== null),
    );
    if (names.length > 0) {
      reasons.push(
        `A person merges this change: it touches ${names.join(", ")}, which person-merges in ${SETUP_PATH} on the default branch lists. It never holds for such a change, so winch does not merge it: a person looks at it and merges.`,
      );
    }
  }
  // The review sees only the commit a submodule names (#186), so a person merges it.
  if (changesSubmodule(repoDir, loaded.commit, tip, env)) {
    reasons.push(
      "A person merges this change: it adds, moves or removes a submodule, and the review sees only the commit a submodule names, not what that commit holds. It never holds for such a change, so winch does not merge it: a person looks at what the submodule brings in and merges.",
    );
  }
  if (reasons.length === 0) return [];
  return [{ name: "a person merges this change", why: reasons.join(" ") }];
}

/** `phase 1, phase 3` of lines `phase <n>: <condition>`; the conditions are the agent's text. */
function phasesOf(lines: readonly string[]): string {
  return [
    ...new Set(lines.map((line) => line.slice(0, line.indexOf(":")))),
  ].join(", ");
}

/**
 * The host's rules stop what winch cannot see, such as a required check that never reported, but
 * only for an account they hold for.
 */
async function bypassCondition(
  host: CodeHost,
  pullRequestId: string,
): Promise<Missing[]> {
  const may = await host.mayBypassRules(pullRequestId);
  if (may === false) return [];
  const said = may
    ? "the host says that the account winch uses may bypass the rules of the default branch, so it would not stop a merge they forbid"
    : "the host does not say whether the account winch uses may bypass the rules of the default branch, and winch takes that as yes";
  return [
    {
      name: "winch may bypass the branch rules",
      why: `winch may bypass the branch rules: ${said}. It holds once the protection of the default branch applies to administrators too, or winch has a token without the right to bypass it.`,
    },
  ];
}

/**
 * What the required checks leave missing (#176): the names the rules require on the default
 * branch count too, as `has not reported` when no check of that name reported on the head. And,
 * when each check that is not green is running or has not reported, the words for the line of
 * `--wait-checks`; else null.
 */
async function checksCondition(
  host: CodeHost,
  pullRequestId: string,
  head: string,
  base: string,
): Promise<{ missing: Missing[]; waiting: string | null }> {
  const names = await host.requiredCheckNames(base);
  const reported = await host.requiredChecks(pullRequestId, head);
  const name = "the required checks are not green";
  const seen = new Set(reported.map((check) => check.name));
  const all: { name: string; result: string }[] = [
    ...reported.map((check) => ({
      name: check.name,
      result: check.conclusion as string,
    })),
    ...names
      .filter((required) => !seen.has(required))
      .map((required) => ({ name: required, result: "has not reported" })),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (all.length === 0) {
    return {
      missing: [
        {
          name,
          why: "The required checks are not green: none has reported on this head, and winch cannot tell that the default branch requires one. It holds once the default branch requires a check and that check passed on this head.",
        },
      ],
      waiting: null,
    };
  }
  const red = all.filter(({ result }) => result !== "success");
  if (red.length === 0) return { missing: [], waiting: null };
  const unfinished = red.filter(
    ({ result }) => result === "pending" || result === "has not reported",
  );
  return {
    missing: [
      {
        name,
        why: `The required checks are not green: ${red.map((check) => `${check.name} (${check.result})`).join(", ")}. It holds once each of them passed on this head.`,
      },
    ],
    waiting:
      unfinished.length === red.length
        ? unfinished
            .map((check) =>
              check.result === "pending"
                ? `${check.name} is still running`
                : `${check.name} has not reported`,
            )
            .join("; ")
        : null,
  };
}

/**
 * The description as the tracker holds it now (#179) against the one requirements.md was taken
 * from. No `keep` is taken here: its commit would move the approved head. Throws when the item,
 * or the time of its last edit, cannot be read.
 */
async function descriptionCondition(session: ItemSession): Promise<Missing[]> {
  const item = await session.tracker.read(session.item.ref);
  const now: ItemSession = { ...session, item };
  if (changedDescription(now) === null) return [];
  if (await descriptionKept(now)) return [];
  return [
    {
      name: "the description changed after the take",
      why: "The description changed after the take: the item's description is not the one requirements.md on this head was taken from, and no answer on this head keeps the taken one. It holds again when the description is back as it was taken. Else a person compares the two texts and merges, or closes the pull request and opens a new item.",
    },
  ];
}

async function verdictCondition(
  session: ItemSession,
  pullRequestId: string,
  head: string,
  binding: boolean,
): Promise<Missing[]> {
  const name = "the binding verdict is not an approve";
  const identity = session.loaded.setup.reviewer.identity;
  if (!binding || identity === null) {
    return [
      {
        name,
        why: `The binding verdict is not an approve: the review of this run is advisory. It holds with reviewer.weight.ci: binding and reviewer.identity in ${SETUP_PATH} on the default branch, and a run on CI whose review approves; the review of a local run never counts.`,
      },
    ];
  }
  const review = await session.host.verdictFor(pullRequestId, head, identity);
  return review?.verdict === "approve"
    ? []
    : [
        {
          name,
          why: `The binding verdict is not an approve: ${review === null ? `no review of ${identity} stands on this head` : `${identity} requests changes on this head`}. It holds once a review of ${identity} approves this head.`,
        },
      ];
}

// The four comments. Each is a function of the head and of what is missing only, with no time,
// link or word of the host in it, so that a run that comes again writes the same and stays silent.

function comment(
  ref: string,
  head: string,
  heading: string,
  lines: string[],
): CommentContent {
  return {
    title: `Merge of item ${ref}`,
    fields: [{ name: "Head", value: head }],
    sections: [{ heading, lines }],
  };
}

function personMerges(ref: string, head: string): CommentContent {
  return comment(ref, head, "A person merges", [
    "The binding review approved this head.",
    `winch does not merge: merge in ${SETUP_PATH} on the default branch is manual, as it also is when the key is left out.`,
  ]);
}

function notMerged(
  ref: string,
  head: string,
  missing: readonly Missing[],
): CommentContent {
  return comment(
    ref,
    head,
    `winch does not merge: ${missing.length} ${missing.length === 1 ? "condition is" : "conditions are"} missing`,
    [
      ...missing.map(({ why }) => why),
      "Until then a person merges. The next winch run reads the conditions again.",
    ],
  );
}

function refused(ref: string, head: string): CommentContent {
  return comment(ref, head, "The host refused the merge", [
    "Every condition of winch held for this head, winch asked the host to merge it (squash), and the host refused: this request merged nothing.",
    "What can be the cause: a rule of the default branch (a review, a check, a branch that has to be up to date, a merge queue), a conflict, a draft, or a repository that does not allow squash merges. The output of the run has the host's words.",
    "A person looks at the pull request; when it is still open, that person merges or takes the cause away, or the next winch run asks again.",
  ]);
}

function notKnown(ref: string, head: string): CommentContent {
  return comment(ref, head, "winch does not know whether the host merged", [
    "Every condition of winch held for this head and winch asked the host to merge it (squash), but got no answer that says what the host did, and the pull request did not read as merged right after it.",
    "What can be the cause: the answer was lost, the host had a fault, or winch's token may not merge. The output of the run has what winch got.",
    "A person looks at the pull request; when it is still open, that person merges, or the next winch run asks again.",
  ]);
}

/** A comment's text as it shows, without what a host may change about its line ends. */
function shown(host: CodeHost, body: string): string {
  return host.shownBody(body.replace(/\r\n?/g, "\n")).trim();
}

/**
 * Writes the comment unless the latest comment that starts as winch's merge comments do already
 * shows the same text. Its author is not asked for: a copy counts only when it says every word
 * winch would write, so all it can do is keep winch from saying the same again.
 */
async function sayOnce(
  host: CodeHost,
  pullRequestId: string,
  content: CommentContent,
): Promise<void> {
  const text = shown(host, renderMarkdown(content));
  const [title] = text.split("\n");
  const latest = (await host.commentsSince(pullRequestId, ALL_COMMENTS))
    .map((comment) => shown(host, comment.text))
    .filter((said) => said.split("\n")[0] === title)
    .at(-1);
  if (latest !== text) await host.writeComment(pullRequestId, content, null);
}
