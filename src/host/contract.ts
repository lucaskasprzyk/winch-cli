// The only view of the code host (where branches and pull requests live) the core of winch
// has. The tracker may be another product, so pull requests are not tracker operations.

import type { CommentContent } from "../content/model.ts";

export interface PullRequest {
  /** Opaque to the core; stored in the execution record and handed back to the adapter. */
  id: string;
  /** Where a person opens the pull request. */
  url: string;
}

export interface NewPullRequest {
  /** The branch to merge. */
  branch: string;
  /** The branch it merges into. */
  base: string;
  /** Plain text. */
  title: string;
  /** Rendered by the adapter in the host's body format, as comments are. */
  body: CommentContent;
}

/**
 * The text of the commit a merge makes (#176): the host sends it as the commit's title and
 * message, so nothing of the pull request's own title or body reaches the default branch.
 */
export interface MergeText {
  title: string;
  message: string;
}

/** A commit as the host names it: 40 lowercase hexadecimal digits. */
export const COMMIT = /^[0-9a-f]{40}$/;

export interface PullRequestState {
  status: "open" | "closed" | "merged";
  /** The commit the pull request's branch is at. */
  head: string;
  /** The branch it merges into. */
  base: string;
  /** The commit its merge put on the base; null unless it is merged. */
  mergeCommit: string | null;
  /** Whether its branch lives in another repository than the one it merges into. */
  fromFork: boolean;
}

export type Verdict = "approve" | "request-changes";

/** A native review of a pull request, pinned to the commit it judged. */
export interface Review {
  verdict: Verdict;
  commit: string;
  /** The identity that published it, as the host names its accounts. */
  author: string;
  /** When it was published, as an ISO 8601 time. */
  at: string;
  /** The body as the host keeps it: the rendered content. */
  body: string;
}

export interface PullRequestComment {
  /** The comment's identifier, as `writeComment` takes and returns it. */
  id: string;
  /** Null when the host names no account, as for a deleted one. */
  author: string | null;
  /** When it was written, as an ISO 8601 time; GitHub gives whole seconds. */
  at: string;
  /** The text as the host keeps it now. */
  text: string;
}

/** What the host answered when it was asked to merge. */
export type MergeAnswer =
  | { kind: "merged" }
  /** The head is not the commit that was to be merged; nothing was merged. */
  | { kind: "moved" }
  /** A rule of the host, or the state of the pull request, keeps it from being merged. */
  | { kind: "refused"; said: string };

/** `success` is any result the host lets a merge through with; `pending` has none yet. */
export type CheckConclusion = "success" | "failure" | "pending";

export interface Check {
  name: string;
  conclusion: CheckConclusion;
  /** Where a person sees the check's run; null when the host gives none. */
  link: string | null;
}

/** The end of a check's log, as the host keeps it. */
export interface CheckLog {
  /** The last bytes of the log, at most as many as asked for, cut between two characters. */
  text: string;
  /** Whether the log holds more than `text`, before it. */
  cut: boolean;
}

/**
 * Every operation that takes a pull request identifier and a commit or a time checks those inputs
 * before it looks at the identifier: a commit that is not 40 lowercase hexadecimal digits, a time
 * that is not one or a review body that does not fit fails with HostError "invalid", and nothing
 * is sent, also for an identifier that names no pull request or that the host never gives.
 */
export interface CodeHost {
  /** The open pull request from `branch` into `base`, or null when there is none. */
  findOpenPullRequest(
    branch: string,
    base: string,
  ): Promise<PullRequest | null>;

  /**
   * Opens a pull request with the body as given; fails with HostError "invalid", and sends
   * nothing, when `pullRequestBodyFits` says the body does not fit. The body is never changed
   * afterwards: the contract has no way to edit it.
   */
  openPullRequest(request: NewPullRequest): Promise<PullRequest>;

  /**
   * Whether the host takes this body for a new pull request, with room left for the link the
   * tracker adds to it (`Tracker.linkPullRequest`). The core cuts the body until it fits.
   */
  pullRequestBodyFits(body: CommentContent): boolean;

  /**
   * A pull request's body, as the host keeps it, back as the text it shows: for a body this host
   * wrote, the strings it was given. Who looks for something in a body looks there, because what
   * the host writes around a character may make a text say what it did not.
   */
  shownBody(body: string): string;

  /** Whether the host takes this content as a comment. The core cuts it until it fits. */
  commentFits(content: CommentContent): boolean;

  /**
   * Creates a comment on the pull request when `commentId` is null, otherwise overwrites the
   * comment with that identifier. Returns the identifier. The body is the rendered content
   * and nothing more. Fails with HostError "not-found", and writes nothing, when the pull
   * request does not exist or the identifier names no comment on it; with HostError "invalid",
   * and sends nothing, when `commentFits` says the content does not fit.
   */
  writeComment(
    pullRequestId: string,
    content: CommentContent,
    commentId: string | null,
  ): Promise<string>;

  /** Fails with HostError "not-found" when the pull request does not exist. */
  pullRequestState(pullRequestId: string): Promise<PullRequestState>;

  /**
   * Publishes a native review with this verdict and body, pinned to `commit`, under the identity
   * the host was built with, and returns it. Fails with HostError "invalid", and sends nothing,
   * when `commit` is not the head of the pull request at the time of the call, or when
   * `commentFits` says the body does not fit: a verdict on old code is never published on new
   * code.
   */
  submitReview(
    pullRequestId: string,
    commit: string,
    verdict: Verdict,
    body: CommentContent,
  ): Promise<Review>;

  /**
   * The latest native review by `identity` (compared without case, as the host names accounts)
   * whose commit is `commit`, or null. A review on another commit does not count, also when it is
   * newer; nor does one that judges nothing (a plain comment). When that latest review was
   * dismissed the answer is null, also when an earlier one on the commit stands: a dismissal
   * takes the identity's verdict on the commit back.
   */
  verdictFor(
    pullRequestId: string,
    commit: string,
    identity: string,
  ): Promise<Review | null>;

  /**
   * Turns on the host's automatic merge (squash) of the open pull request, on condition that its
   * head is `expectedHead`. Fails with HostError "invalid", and turns on nothing, when the pull
   * request is not open or its head is another commit. Nothing in winch calls it: a merge the
   * host carries out later rests on the host's rules alone (#68, docs/architecture.md, "The
   * merge after an approve").
   */
  enableAutoMerge(pullRequestId: string, expectedHead: string): Promise<void>;

  /**
   * Whether the account winch acts as may bypass the host's rules and merge the pull request
   * although they forbid it; null when the host does not say. For such an account a merge the
   * rules should stop is not refused.
   */
  mayBypassRules(pullRequestId: string): Promise<boolean | null>;

  /**
   * Asks the host once to merge (squash) the pull request, on condition that its head is
   * `expectedHead`, under the host's own rules: it asks for no bypass of any. An answer that is
   * none of `MergeAnswer`, or none at all, fails with HostError "failed", and then the merge may
   * have happened: the caller reads `pullRequestState`. A pull request that does not exist fails
   * "not-found".
   */
  mergePullRequest(
    pullRequestId: string,
    expectedHead: string,
    text: MergeText,
  ): Promise<MergeAnswer>;

  /**
   * The comments on the pull request written in the second of `since` (ISO 8601) or later, oldest
   * first. The resolution is the second, as GitHub gives its times: a comment written in the same
   * second as `since` is kept, also when `since` has a fraction the comment's time lacks.
   */
  commentsSince(
    pullRequestId: string,
    since: string,
  ): Promise<PullRequestComment[]>;

  /**
   * Each check the host requires to pass before it merges the pull request, as it reported on
   * `commit`: the latest run of each name. A required check that has not reported on the commit
   * yet is not listed. GitHub fails with HostError "not-found" for a commit it does not know; the
   * stand-in knows no commits and gives none.
   */
  requiredChecks(pullRequestId: string, commit: string): Promise<Check[]>;

  /**
   * The names of the checks the host's rules require on `branch`, sorted and each once, whether
   * or not they reported on any commit; none for a branch no rule covers. GitHub gives the union
   * of its branch protection rule and its rulesets. A branch the host does not know fails with
   * HostError "not-found"; a read that fails, or an answer of another shape, with "failed":
   * never an empty list, which would say that nothing is required.
   */
  requiredCheckNames(branch: string): Promise<string[]>;

  /**
   * Dismisses the verdict `verdictFor` gives for `commit` and `identity`, with `message` shown on
   * the host beside it, and returns the review it dismissed; null when there is none to dismiss.
   * A message that is empty fails with HostError "invalid", and nothing is sent (#67: an approval
   * whose pull request changed while it was published is taken back).
   */
  dismissVerdict(
    pullRequestId: string,
    commit: string,
    identity: string,
    message: string,
  ): Promise<Review | null>;

  /**
   * The end of the log of the required check `name` as it reported on `commit` (the run
   * `requiredChecks` lists), at most `maxBytes` UTF-8 bytes; null when no required check of that
   * name reported on the commit, or the host keeps no log of it (a commit status, a check another
   * program than the host's own workflows reports, a log that is gone). A `maxBytes` that is not a
   * whole number of at least 1, or an empty name, fails with HostError "invalid" (#67: the
   * reviewer on CI gets the log of a failed check instead of a shell).
   */
  checkLog(
    pullRequestId: string,
    commit: string,
    name: string,
    maxBytes: number,
  ): Promise<CheckLog | null>;
}

/**
 * The last `maxBytes` bytes of `text` as UTF-8, starting at a character, and whether anything
 * was left out before them.
 */
export function logEnd(text: Buffer, maxBytes: number): CheckLog {
  if (text.length <= maxBytes) {
    return { text: text.toString("utf8"), cut: false };
  }
  let start = text.length - maxBytes;
  // A byte 10xxxxxx continues a character that starts before it.
  while (start < text.length && ((text[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return { text: text.subarray(start).toString("utf8"), cut: true };
}

export type HostErrorKind = "not-found" | "invalid" | "failed";

export class HostError extends Error {
  readonly kind: HostErrorKind;

  constructor(kind: HostErrorKind, message: string) {
    super(message);
    this.name = "HostError";
    this.kind = kind;
  }
}
