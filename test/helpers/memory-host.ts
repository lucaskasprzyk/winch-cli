import { createHash } from "node:crypto";
import { renderMarkdown, shownText } from "../../src/content/markdown.ts";
import type { CommentContent } from "../../src/content/model.ts";
import {
  type Check,
  type CheckLog,
  COMMIT,
  type CodeHost,
  HostError,
  logEnd,
  type MergeAnswer,
  type MergeText,
  type NewPullRequest,
  type PullRequest,
  type PullRequestComment,
  type PullRequestState,
  type Review,
  type Verdict,
} from "../../src/host/contract.ts";

export interface StoredComment {
  id: string;
  body: string;
  author: string | null;
  at: string;
}

/** A review as the host keeps it; `dismissed` is what a person can do to it on the host. */
export interface StoredReview extends Review {
  dismissed: boolean;
}

export interface StoredPull {
  id: string;
  url: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  open: boolean;
  /** The commit the branch is at. */
  head: string;
  /** Set when the pull request was merged; it is then not open. */
  mergeCommit: string | null;
  fromFork: boolean;
  comments: StoredComment[];
  reviews: StoredReview[];
  /** The automatic merge turned on, with the head it was turned on for. */
  autoMerge: { method: "squash"; head: string } | null;
}

/** A check as it reported on a commit, in the order the reports came. */
export interface StoredCheck extends Check {
  commit: string;
  required: boolean;
  /** The run's log as the host keeps it; left out, the host keeps none (a commit status). */
  log?: string;
}

export type HostOperation =
  | "find"
  | "open"
  | "comment"
  | "state"
  | "review"
  | "verdict"
  | "auto-merge"
  | "merge"
  | "bypass"
  | "comments"
  | "checks"
  | "dismiss"
  | "log";

interface Store {
  pulls: StoredPull[];
  checks: StoredCheck[];
  faults: Map<HostOperation, number>;
  lastPull: number;
  lastComment: number;
}

/** The commit a branch of the stand-in is at until a test moves it: a fixed one per branch. */
export function standInHead(branch: string): string {
  return createHash("sha1").update(`head of ${branch}`).digest("hex");
}

/**
 * Pull requests in memory, with faults a test can arm for the next call of an operation. The
 * host acts as one identity, and the clock gives the time of what it writes. Like GitHub's host
 * it checks a call's inputs before it looks for the pull request.
 */
export class MemoryHost implements CodeHost {
  /** The most UTF-8 bytes of a rendered body `pullRequestBodyFits` takes; no limit by default. */
  bodyLimit = Number.POSITIVE_INFINITY;
  /** The most UTF-8 bytes of a rendered comment `commentFits` takes; no limit by default. */
  commentLimit = Number.POSITIVE_INFINITY;
  /** The time of each write; the machine's clock by default. */
  clock: () => string = () => new Date().toISOString();
  /** Why the host's rules refuse every merge; null when they allow it. */
  mergeRefusal: string | null = null;
  /** Whether winch's account may bypass the rules; null when the host does not say. */
  bypass: boolean | null = false;
  /** The names the host's rules require on every branch, as a test sets them; none by default. */
  requiredNames: string[] = [];
  /** Each time the host was asked to merge through the contract, in order. */
  readonly mergeCalls: { pullRequestId: string; head: string }[] = [];
  /** The title and message of each merge asked for, beside `mergeCalls` (#176). */
  readonly mergeTexts: MergeText[] = [];
  /** The commit a new pull request's branch is at. */
  headOf: (branch: string) => string = standInHead;
  readonly identity: string;
  readonly #store: Store = {
    pulls: [],
    checks: [],
    faults: new Map(),
    lastPull: 0,
    lastComment: 0,
  };

  constructor(identity = "winch-author") {
    this.identity = identity;
  }

  get pulls(): StoredPull[] {
    return this.#store.pulls;
  }

  /** The next `times` calls of `operation` fail as GitHub's 5xx would. */
  fail(operation: HostOperation, times = 1): void {
    this.#store.faults.set(operation, times);
  }

  // What people and other programs do on the host between two calls.

  /** A pull request someone else opened, in any state; returns its identifier. */
  addPull(
    pull: Partial<Omit<StoredPull, "id" | "url">> & { branch: string },
  ): string {
    const stored = this.#newPull({
      base: "main",
      title: pull.branch,
      body: "",
      ...pull,
    });
    return stored.id;
  }

  /** Someone pushes to the pull request's branch. */
  push(pullRequestId: string, commit: string): void {
    this.#pull(pullRequestId).head = commit;
  }

  /** Someone merges the pull request; the merge puts `mergeCommit` on the base. */
  merge(pullRequestId: string, mergeCommit: string): void {
    const pull = this.#pull(pullRequestId);
    pull.open = false;
    pull.mergeCommit = mergeCommit;
  }

  close(pullRequestId: string): void {
    this.#pull(pullRequestId).open = false;
  }

  /** Someone writes a comment at a given time; returns its identifier. */
  addComment(
    pullRequestId: string,
    author: string | null,
    at: string,
    text: string,
  ): string {
    this.#store.lastComment += 1;
    const id = `pr-comment-${this.#store.lastComment}`;
    this.#pull(pullRequestId).comments.push({ id, body: text, author, at });
    return id;
  }

  /** A person dismisses the latest review of `identity`, named without case as on GitHub. */
  dismissLatestReview(pullRequestId: string, identity: string): void {
    const review = this.#pull(pullRequestId)
      .reviews.filter(
        (candidate) =>
          candidate.author.toLowerCase() === identity.toLowerCase(),
      )
      .at(-1);
    if (review !== undefined) review.dismissed = true;
  }

  /** A check reports on a commit; a later report of the same name is a run again. */
  reportCheck(check: StoredCheck): void {
    this.#store.checks.push(check);
  }

  // The contract.

  async findOpenPullRequest(
    branch: string,
    base: string,
  ): Promise<PullRequest | null> {
    this.#fault("find");
    const open = this.pulls.filter(
      (pull) =>
        pull.open &&
        !pull.fromFork &&
        pull.branch === branch &&
        pull.base === base,
    );
    if (open.length > 1) throw new HostError("failed", "more than one");
    const [pull] = open;
    return pull === undefined ? null : { id: pull.id, url: pull.url };
  }

  pullRequestBodyFits(body: CommentContent): boolean {
    return Buffer.byteLength(renderMarkdown(body)) <= this.bodyLimit;
  }

  shownBody(body: string): string {
    return shownText(body);
  }

  commentFits(content: CommentContent): boolean {
    return Buffer.byteLength(renderMarkdown(content)) <= this.commentLimit;
  }

  async openPullRequest(request: NewPullRequest): Promise<PullRequest> {
    this.#fault("open");
    if (!this.pullRequestBodyFits(request.body)) {
      throw new HostError("invalid", "the body is too long");
    }
    if (
      this.pulls.some(
        (pull) =>
          pull.open &&
          !pull.fromFork &&
          pull.branch === request.branch &&
          pull.base === request.base,
      )
    ) {
      throw new HostError("failed", "A pull request already exists");
    }
    const pull = this.#newPull({
      branch: request.branch,
      base: request.base,
      title: request.title,
      body: renderMarkdown(request.body),
    });
    return { id: pull.id, url: pull.url };
  }

  async writeComment(
    pullRequestId: string,
    content: CommentContent,
    commentId: string | null,
  ): Promise<string> {
    this.#fault("comment");
    const pull = this.#pull(pullRequestId);
    if (!this.commentFits(content)) {
      throw new HostError("invalid", "the comment is too long");
    }
    const body = renderMarkdown(content);
    if (commentId === null) {
      return this.addComment(pullRequestId, this.identity, this.clock(), body);
    }
    const comment = pull.comments.find(
      (candidate) => candidate.id === commentId,
    );
    if (comment === undefined) {
      throw new HostError("not-found", `No comment ${commentId}`);
    }
    comment.body = body;
    return commentId;
  }

  async pullRequestState(pullRequestId: string): Promise<PullRequestState> {
    this.#fault("state");
    const pull = this.#pull(pullRequestId);
    return {
      status: pull.open
        ? "open"
        : pull.mergeCommit === null
          ? "closed"
          : "merged",
      head: pull.head,
      base: pull.base,
      mergeCommit: pull.mergeCommit,
      fromFork: pull.fromFork,
    };
  }

  async submitReview(
    pullRequestId: string,
    commit: string,
    verdict: Verdict,
    body: CommentContent,
  ): Promise<Review> {
    this.#fault("review");
    checkCommit(commit);
    if (!this.commentFits(body)) {
      throw new HostError("invalid", "the review is too long");
    }
    const pull = this.#pull(pullRequestId);
    if (pull.head !== commit) {
      throw new HostError("invalid", `${commit} is not the head`);
    }
    const review: Review = {
      verdict,
      commit,
      author: this.identity,
      at: this.clock(),
      body: renderMarkdown(body),
    };
    pull.reviews.push({ ...review, dismissed: false });
    return review;
  }

  async verdictFor(
    pullRequestId: string,
    commit: string,
    identity: string,
  ): Promise<Review | null> {
    this.#fault("verdict");
    checkCommit(commit);
    const latest = this.#pull(pullRequestId)
      .reviews.filter(
        (review) =>
          review.author.toLowerCase() === identity.toLowerCase() &&
          review.commit === commit,
      )
      .at(-1);
    if (latest === undefined || latest.dismissed) return null;
    const { dismissed: _, ...review } = latest;
    return review;
  }

  async enableAutoMerge(
    pullRequestId: string,
    expectedHead: string,
  ): Promise<void> {
    this.#fault("auto-merge");
    checkCommit(expectedHead);
    const pull = this.#pull(pullRequestId);
    if (!pull.open) throw new HostError("invalid", "not open");
    if (pull.head !== expectedHead) {
      throw new HostError("invalid", `the head is ${pull.head}`);
    }
    pull.autoMerge = { method: "squash", head: expectedHead };
  }

  async mayBypassRules(pullRequestId: string): Promise<boolean | null> {
    this.#fault("bypass");
    this.#pull(pullRequestId);
    return this.bypass;
  }

  async mergePullRequest(
    pullRequestId: string,
    expectedHead: string,
    text: MergeText,
  ): Promise<MergeAnswer> {
    checkCommit(expectedHead);
    this.mergeCalls.push({ pullRequestId, head: expectedHead });
    this.mergeTexts.push(text);
    this.#fault("merge");
    const pull = this.#pull(pullRequestId);
    if (!pull.open) return { kind: "refused", said: "not open" };
    if (pull.head !== expectedHead) return { kind: "moved" };
    if (this.mergeRefusal !== null) {
      return { kind: "refused", said: this.mergeRefusal };
    }
    this.merge(pullRequestId, standInHead(`merge of ${expectedHead}`));
    return { kind: "merged" };
  }

  async commentsSince(
    pullRequestId: string,
    since: string,
  ): Promise<PullRequestComment[]> {
    this.#fault("comments");
    const from = Date.parse(since);
    if (Number.isNaN(from)) throw new HostError("invalid", "not a time");
    const second = Math.floor(from / 1000);
    return this.#pull(pullRequestId)
      .comments.filter(
        (comment) => Math.floor(Date.parse(comment.at) / 1000) >= second,
      )
      .map((comment) => ({
        id: comment.id,
        author: comment.author,
        at: comment.at,
        text: comment.body,
      }));
  }

  async requiredCheckNames(_branch: string): Promise<string[]> {
    this.#fault("checks");
    return [...new Set(this.requiredNames)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  }

  async requiredChecks(
    pullRequestId: string,
    commit: string,
  ): Promise<Check[]> {
    this.#fault("checks");
    checkCommit(commit);
    this.#pull(pullRequestId);
    const latest = new Map<string, Check>();
    for (const check of this.#store.checks) {
      if (check.commit !== commit || !check.required) continue;
      latest.set(check.name, {
        name: check.name,
        conclusion: check.conclusion,
        link: check.link,
      });
    }
    return [...latest.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  async dismissVerdict(
    pullRequestId: string,
    commit: string,
    identity: string,
    message: string,
  ): Promise<Review | null> {
    this.#fault("dismiss");
    checkCommit(commit);
    if (message.trim() === "") {
      throw new HostError("invalid", "a dismissal needs a message");
    }
    const latest = this.#pull(pullRequestId)
      .reviews.filter(
        (review) =>
          review.author.toLowerCase() === identity.toLowerCase() &&
          review.commit === commit,
      )
      .at(-1);
    if (latest === undefined || latest.dismissed) return null;
    latest.dismissed = true;
    this.dismissals.push({ pullRequestId, commit, message });
    const { dismissed: _, ...review } = latest;
    return review;
  }

  /** Every dismissal this host made through `dismissVerdict`, in order. */
  readonly dismissals: {
    pullRequestId: string;
    commit: string;
    message: string;
  }[] = [];

  async checkLog(
    pullRequestId: string,
    commit: string,
    name: string,
    maxBytes: number,
  ): Promise<CheckLog | null> {
    this.#fault("log");
    checkCommit(commit);
    if (name === "" || !Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new HostError("invalid", "a log needs a name and a size");
    }
    this.#pull(pullRequestId);
    const latest = this.#store.checks
      .filter(
        (check) =>
          check.commit === commit && check.required && check.name === name,
      )
      .at(-1);
    if (latest?.log === undefined) return null;
    return logEnd(Buffer.from(latest.log), maxBytes);
  }

  #newPull(
    fields: Partial<Omit<StoredPull, "id" | "url">> & {
      branch: string;
      base: string;
      title: string;
      body: string;
    },
  ): StoredPull {
    this.#store.lastPull += 1;
    const number = this.#store.lastPull;
    const pull: StoredPull = {
      id: String(number),
      url: `https://host.example/acme/widgets/pull/${number}`,
      open: true,
      head: this.headOf(fields.branch),
      mergeCommit: null,
      fromFork: false,
      comments: [],
      reviews: [],
      autoMerge: null,
      ...fields,
    };
    this.pulls.push(pull);
    return pull;
  }

  #pull(pullRequestId: string): StoredPull {
    const pull = this.pulls.find((candidate) => candidate.id === pullRequestId);
    if (pull === undefined) {
      throw new HostError("not-found", `No pull request ${pullRequestId}`);
    }
    return pull;
  }

  #fault(operation: HostOperation): void {
    const left = this.#store.faults.get(operation) ?? 0;
    if (left === 0) return;
    this.#store.faults.set(operation, left - 1);
    throw new HostError("failed", `${operation} failed on purpose`);
  }
}

function checkCommit(commit: string): void {
  if (!COMMIT.test(commit)) {
    throw new HostError("invalid", `${JSON.stringify(commit)} is not a commit`);
  }
}
