import { renderMarkdown, shownText } from "../content/markdown.ts";
import type { CommentContent } from "../content/model.ts";
import { type FetchLike, GitHubClient, messageOf } from "../github/client.ts";
import {
  type Check,
  type CheckConclusion,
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
} from "./contract.ts";

export interface GitHubHostOptions {
  owner: string;
  repo: string;
  /** Where the token is read from; defaults to the process environment. */
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  apiUrl?: string;
  webUrl?: string;
}

interface GitHubPull {
  number?: unknown;
  node_id?: unknown;
  url?: unknown;
  html_url?: unknown;
  state?: unknown;
  merged?: unknown;
  merge_commit_sha?: unknown;
  head?: {
    ref?: unknown;
    sha?: unknown;
    repo?: { full_name?: unknown } | null;
  };
  base?: { ref?: unknown };
}

interface GitHubComment {
  id?: unknown;
  issue_url?: unknown;
  user?: { login?: unknown } | null;
  created_at?: unknown;
  body?: unknown;
}

interface GitHubReview {
  id?: unknown;
  user?: { login?: unknown } | null;
  state?: unknown;
  commit_id?: unknown;
  submitted_at?: unknown;
  body?: unknown;
  pull_request_url?: unknown;
}

/** The start of the second a time in milliseconds falls in. */
function wholeSecond(time: number): number {
  return Math.floor(time / 1000) * 1000;
}

/** The review event GitHub takes for each verdict, and the state it gives the review. */
const REVIEW: Record<Verdict, { event: string; state: string }> = {
  approve: { event: "APPROVE", state: "APPROVED" },
  "request-changes": { event: "REQUEST_CHANGES", state: "CHANGES_REQUESTED" },
};

/**
 * Whether winch's account may bypass the branch's rules. Only GraphQL has it: "Indicates whether
 * the viewer can bypass branch protections and merge the pull request immediately" (GraphQL
 * reference, `PullRequest`).
 */
export const BYPASS_QUERY = `query WinchMayBypass($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      viewerCanMergeAsAdmin
    }
  }
}`;

/**
 * GitHub's REST API has no endpoint that turns on the automatic merge; GraphQL's
 * `enablePullRequestAutoMerge` does, and refuses when the head is not `expectedHeadOid`
 * (docs.github.com, GraphQL reference "Pull requests").
 */
export const AUTO_MERGE_MUTATION = `mutation WinchEnableAutoMerge($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid, mergeMethod: SQUASH}) {
    pullRequest { number autoMergeRequest { mergeMethod } }
  }
}`;

/**
 * Whether a check is required for a pull request is told only by GraphQL's `isRequired`, "Whether
 * this is required to pass before merging for a specific pull request" (docs.github.com, GraphQL
 * reference "Checks" and "Commits"); `gh pr checks --required` asks the same. Which rules it reads
 * (branch protection, rulesets) and with what rights is not documented and not measured.
 */
export const REQUIRED_CHECKS_QUERY = `query WinchRequiredChecks($owner: String!, $repo: String!, $commit: GitObjectID!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    object(oid: $commit) {
      __typename
      ... on Commit {
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun { name status conclusion detailsUrl permalink startedAt databaseId checkSuite { workflowRun { databaseId } } isRequired(pullRequestNumber: $number) }
              ... on StatusContext { context state targetUrl createdAt isRequired(pullRequestNumber: $number) }
            }
          }
        }
      }
    }
  }
}`;

/**
 * The checks a branch protection rule requires on a branch: GraphQL's `refUpdateRule` gives
 * `requiredStatusCheckContexts` to a token that may not read the rule itself (`branchProtectionRule`
 * and `GET /branches/{branch}/protection` were refused to the author app's token, measured on
 * 2026-12-17). Rulesets are read by REST in `requiredCheckNames`.
 */
export const REQUIRED_NAMES_QUERY = `query WinchRequiredNames($owner: String!, $repo: String!, $ref: String!) {
  repository(owner: $owner, name: $repo) {
    ref(qualifiedName: $ref) {
      refUpdateRule { requiredStatusCheckContexts }
    }
  }
}`;

interface RollupNode {
  __typename?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  detailsUrl?: unknown;
  permalink?: unknown;
  startedAt?: unknown;
  context?: unknown;
  state?: unknown;
  targetUrl?: unknown;
  createdAt?: unknown;
  isRequired?: unknown;
  databaseId?: unknown;
  checkSuite?: { workflowRun?: { databaseId?: unknown } | null } | null;
}

interface GitHubJob {
  id?: unknown;
  check_run_url?: unknown;
}

/** Where a check run of GitHub Actions keeps its log: the workflow run and the check run. */
interface RunOf {
  workflowRun: number;
  checkRun: number;
}

/** The latest run of a required check, with where its log is when GitHub Actions ran it. */
interface LatestCheck {
  at: number;
  check: Check;
  run: RunOf | null;
}

interface ChecksAnswer {
  repository?: {
    object?: {
      __typename?: unknown;
      statusCheckRollup?: {
        contexts?: {
          pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
          nodes?: unknown;
        };
      } | null;
    } | null;
  } | null;
}

/**
 * A required check passes with `SUCCESS`, `NEUTRAL` or `SKIPPED` (docs.github.com, "About
 * protected branches": "successful, skipped, or neutral"). Every other conclusion of a completed
 * run is a failure, `STALE` too: GitHub gave up on the run, which will not turn green by itself.
 */
function checkRunConclusion(
  status: unknown,
  conclusion: unknown,
): CheckConclusion {
  if (status !== "COMPLETED") return "pending";
  return conclusion === "SUCCESS" ||
    conclusion === "NEUTRAL" ||
    conclusion === "SKIPPED"
    ? "success"
    : "failure";
}

function statusConclusion(state: unknown): CheckConclusion {
  if (state === "SUCCESS") return "success";
  if (state === "PENDING" || state === "EXPECTED") return "pending";
  return "failure";
}

/**
 * winch's limit for a pull request's body and a comment. GitHub's documentation states no limit; two reports
 * quote its API refusing more than 65536 and 65535 characters, but on 8 Dec it took 70000
 * (docs/architecture.md, "The size of the body"). Until a limit is measured, winch keeps the lower
 * reported number: a body it takes is one GitHub takes.
 */
export const BODY_LIMIT = 65535;

/**
 * Room kept free for the line the tracker's link adds (`Closes <owner>/<repo>#<n>`, at most
 * about 150 characters on GitHub), so that the link's own write of the body is not refused.
 */
export const LINK_ROOM = 1024;

/**
 * Whether a rendered body fits. It counts UTF-8 bytes, never fewer than the characters GitHub
 * counts, in whichever unit it counts them.
 */
function fits(markdown: string): boolean {
  return Buffer.byteLength(markdown, "utf8") <= BODY_LIMIT - LINK_ROOM;
}

/**
 * GitHub's closing keywords (docs.github.com, "Linking a pull request to an issue"), each
 * followed by an optional colon, white space and a reference. A reference (`#3`, `GH-3`,
 * `owner/repo#3`, an issue's URL) always starts with `#` or holds a digit. Before `#` the white
 * space is optional (`fixes#7`); before any other reference a colon or white space is required
 * (`closes:GH-5`, `Fixes acme/other#4`), so that a path or a branch holding a keyword and a digit
 * (`winch/7-fix-2-bugs`, `src/prefix/v2.ts`) stays as it is. A word joined to a reference by any
 * other character (`fixes(#12)`) is left too: whether GitHub reads it is not measured. The
 * lookahead stops at the keyword's end, so the match is the keyword alone, also inside a longer
 * word: GitHub's own boundary is not documented. A reference never holds a double quote, so a
 * keyword already in quotes is not matched again.
 */
const KEYWORD = "(close[sd]?|fix(?:e[sd])?|resolve[sd]?)";
const REFERENCE = '(?=:?\\s*#|(?::\\s*|\\s+)[^\\s"]*\\d)';
const CLOSING = new RegExp(`${KEYWORD}${REFERENCE}`, "gi");
const QUOTED = new RegExp(`"${KEYWORD}"${REFERENCE}`, "gi");

/**
 * The text with every closing keyword that a reference follows put in double quotes, so that
 * the keyword is followed by a quote, not by the colon or white space GitHub's syntax needs.
 * A backslash escape would not do: a squash merge may copy the body's source into the commit
 * message, where GitHub reads keywords in the plain text. Applying it twice changes nothing.
 */
export function closesNothing(text: string): string {
  return text.replace(CLOSING, '"$1"');
}

/**
 * The body of a new pull request: the content rendered as every comment is, after every string
 * of it lost its closing keywords (`closesNothing`). The body is built from an agent's text, and
 * a keyword with a reference in it would close another item when the pull request is merged;
 * only the tracker's link closes the item.
 */
export function pullRequestMarkdown(content: CommentContent): string {
  return renderMarkdown({
    title: closesNothing(content.title),
    fields: content.fields.map((field) => ({
      name: closesNothing(field.name),
      value: closesNothing(field.value),
    })),
    sections: content.sections.map((section) => ({
      ...section,
      heading: closesNothing(section.heading),
      lines: section.lines.map(closesNothing),
      ...(section.table === undefined
        ? {}
        : {
            table: {
              columns: section.table.columns.map(closesNothing),
              rows: section.table.rows.map((row) => row.map(closesNothing)),
            },
          }),
    })),
  });
}

/** Pull requests and their comments on GitHub, in the repository `origin` points to. */
export class GitHubHost implements CodeHost {
  readonly #owner: string;
  readonly #repo: string;
  readonly #client: GitHubClient;
  readonly #webUrl: string;

  constructor(options: GitHubHostOptions) {
    this.#owner = options.owner;
    this.#repo = options.repo;
    this.#client = new GitHubClient({
      env: options.env ?? process.env,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
      error: (kind, message) => new HostError(kind, message),
    });
    this.#webUrl = (options.webUrl ?? "https://github.com").replace(/\/$/, "");
  }

  async findOpenPullRequest(
    branch: string,
    base: string,
  ): Promise<PullRequest | null> {
    const head = encodeURIComponent(`${this.#owner}:${branch}`);
    const path = `${this.#repoPath()}/pulls?state=open&head=${head}&base=${encodeURIComponent(base)}&per_page=100`;
    const pulls = await this.#client.call<unknown>("GET", path);
    if (!Array.isArray(pulls)) {
      throw new HostError(
        "failed",
        `GitHub's answer to GET ${path} is not a list`,
      );
    }
    const found = pulls.map((pull: GitHubPull) =>
      this.#checked(pull, branch, base, `GET ${path}`),
    );
    if (found.length > 1) {
      throw new HostError(
        "failed",
        `more than one open pull request from ${branch} into ${base}: ${found.map((pull) => pull.url).join(", ")}`,
      );
    }
    return found[0] ?? null;
  }

  async openPullRequest(request: NewPullRequest): Promise<PullRequest> {
    const path = `${this.#repoPath()}/pulls`;
    const body = pullRequestMarkdown(request.body);
    if (!fits(body)) {
      throw new HostError(
        "invalid",
        `the body of the pull request from ${request.branch} has ${Buffer.byteLength(body)} bytes, and winch sends at most ${BODY_LIMIT - LINK_ROOM} bytes, keeping ${LINK_ROOM} of its limit of ${BODY_LIMIT} for the closing link`,
      );
    }
    const pull = await this.#client.call<GitHubPull>("POST", path, {
      // A squash merge makes the title the commit's subject, where GitHub reads keywords too.
      title: closesNothing(request.title),
      head: request.branch,
      base: request.base,
      body,
    });
    return this.#checked(pull, request.branch, request.base, `POST ${path}`);
  }

  pullRequestBodyFits(body: CommentContent): boolean {
    return fits(pullRequestMarkdown(body));
  }

  /** The quotes of `closesNothing` go too: they would end a name (`/src/hot"fix" 12`). */
  shownBody(body: string): string {
    return shownText(body).replace(QUOTED, "$1");
  }

  /** A comment gets no link appended, so its limit is the body's whole limit. */
  commentFits(content: CommentContent): boolean {
    return Buffer.byteLength(renderMarkdown(content), "utf8") <= BODY_LIMIT;
  }

  async writeComment(
    pullRequestId: string,
    content: CommentContent,
    commentId: string | null,
  ): Promise<string> {
    const body = renderMarkdown(content);
    if (!this.commentFits(content)) {
      throw new HostError(
        "invalid",
        `the comment has ${Buffer.byteLength(body)} bytes, and winch sends at most ${BODY_LIMIT}`,
      );
    }
    const number = this.#digits(pullRequestId, "pull request");
    const id = commentId === null ? null : this.#digits(commentId, "comment");
    // Comments on a pull request go through the issue endpoints, which take an item number
    // too; reading the pull request first keeps a comment off anything that is not one.
    await this.#readPull(number);
    if (id === null) {
      const path = `${this.#repoPath()}/issues/${number}/comments`;
      const comment = await this.#client.call<GitHubComment>("POST", path, {
        body,
      });
      if (
        !Number.isSafeInteger(comment.id) ||
        this.#client.numberAt(
          comment.issue_url,
          this.#owner,
          this.#repo,
          "issues",
        ) !== number
      ) {
        throw new HostError(
          "failed",
          `GitHub's answer to POST ${path} names no comment on pull request ${number}`,
        );
      }
      return String(comment.id);
    }
    const path = `${this.#repoPath()}/issues/comments/${id}`;
    const notHere = new HostError(
      "not-found",
      `No comment ${JSON.stringify(commentId)} on pull request ${number}`,
    );
    // The endpoint takes the comment identifier alone, so a stored identifier of another
    // pull request or item would overwrite that one's comment.
    const current = await this.#client.call<GitHubComment>("GET", path);
    if (
      current.id !== id ||
      this.#client.numberAt(
        current.issue_url,
        this.#owner,
        this.#repo,
        "issues",
      ) !== number
    ) {
      throw notHere;
    }
    const written = await this.#client.call<GitHubComment>("PATCH", path, {
      body,
    });
    if (written.id !== id) {
      throw new HostError(
        "failed",
        `GitHub answered PATCH ${path} with another comment (${String(written.id)})`,
      );
    }
    return String(id);
  }

  async pullRequestState(pullRequestId: string): Promise<PullRequestState> {
    const number = this.#digits(pullRequestId, "pull request");
    const pull = await this.#readPull(number);
    const head = pull.head?.sha;
    const base = pull.base?.ref;
    const mergeCommit = pull.merge_commit_sha;
    if (
      (pull.state !== "open" && pull.state !== "closed") ||
      typeof pull.merged !== "boolean" ||
      typeof head !== "string" ||
      !COMMIT.test(head) ||
      typeof base !== "string" ||
      (pull.merged &&
        (typeof mergeCommit !== "string" || !COMMIT.test(mergeCommit)))
    ) {
      throw new HostError(
        "failed",
        `GitHub's answer for pull request ${number} lacks its state, merge, head or base`,
      );
    }
    const headRepo = pull.head?.repo?.full_name;
    return {
      status: pull.merged ? "merged" : pull.state,
      head,
      base,
      // Before the merge GitHub's merge_commit_sha names a test merge, which is on no branch
      // (docs.github.com, REST "Get a pull request").
      mergeCommit: pull.merged ? (mergeCommit as string) : null,
      // A fork that was deleted leaves no repository; its branch is not this repository's either.
      fromFork:
        typeof headRepo !== "string" ||
        headRepo.toLowerCase() !== this.#fullName(),
    };
  }

  async submitReview(
    pullRequestId: string,
    commit: string,
    verdict: Verdict,
    body: CommentContent,
  ): Promise<Review> {
    this.#commit(commit);
    const markdown = renderMarkdown(body);
    if (!this.commentFits(body)) {
      throw new HostError(
        "invalid",
        `the review has ${Buffer.byteLength(markdown)} bytes, and winch sends at most ${BODY_LIMIT}`,
      );
    }
    const number = this.#digits(pullRequestId, "pull request");
    const pull = await this.#readPull(number);
    if (pull.head?.sha !== commit) {
      throw new HostError(
        "invalid",
        `${commit} is not the head of pull request ${number} (its head is ${String(pull.head?.sha)}); no review is sent`,
      );
    }
    // GitHub takes any commit_id and defaults to the head when there is none (REST "Create a
    // review for a pull request"): the commit is always sent, so that a head that moves after
    // the read above leaves the review on the commit it judged.
    const path = `${this.#repoPath()}/pulls/${number}/reviews`;
    const answer = await this.#client.call<GitHubReview>("POST", path, {
      commit_id: commit,
      event: REVIEW[verdict].event,
      body: markdown,
    });
    const review = this.#review(answer);
    if (
      review === null ||
      review.verdict !== verdict ||
      review.commit !== commit ||
      this.#client.numberAt(
        answer.pull_request_url,
        this.#owner,
        this.#repo,
        "pulls",
      ) !== number
    ) {
      throw new HostError(
        "failed",
        `GitHub's answer to POST ${path} is not a review ${REVIEW[verdict].event} of ${commit} on pull request ${number}; look at the pull request's reviews, one may stand`,
      );
    }
    return review;
  }

  async verdictFor(
    pullRequestId: string,
    commit: string,
    identity: string,
  ): Promise<Review | null> {
    this.#commit(commit);
    const number = this.#digits(pullRequestId, "pull request");
    return (
      (await this.#latestVerdict(number, commit, identity))?.review ?? null
    );
  }

  /** The verdict of `identity` on `commit`, with GitHub's review it comes from; null when none. */
  async #latestVerdict(
    number: number,
    commit: string,
    identity: string,
  ): Promise<{ raw: GitHubReview; review: Review } | null> {
    const reviews = await this.#client.list<GitHubReview>(
      `${this.#repoPath()}/pulls/${number}/reviews`,
    );
    // GitHub lists the reviews in chronological order (REST "List reviews for a pull request").
    // A dismissal changes the state of the review it dismisses; a plain comment changes no
    // verdict, as on GitHub's own page.
    const latest = reviews
      .filter(
        (review) =>
          typeof review.user?.login === "string" &&
          review.user.login.toLowerCase() === identity.toLowerCase() &&
          review.commit_id === commit &&
          (review.state === "APPROVED" ||
            review.state === "CHANGES_REQUESTED" ||
            review.state === "DISMISSED"),
      )
      .at(-1);
    if (latest === undefined || latest.state === "DISMISSED") return null;
    const review = this.#review(latest);
    if (review === null) {
      throw new HostError(
        "failed",
        `GitHub listed a review of pull request ${number} without its author, time or body`,
      );
    }
    return { raw: latest, review };
  }

  async enableAutoMerge(
    pullRequestId: string,
    expectedHead: string,
  ): Promise<void> {
    this.#commit(expectedHead);
    const number = this.#digits(pullRequestId, "pull request");
    const pull = await this.#readPull(number);
    if (pull.state !== "open" || pull.merged === true) {
      throw new HostError(
        "invalid",
        `pull request ${number} is not open; no automatic merge is turned on`,
      );
    }
    if (pull.head?.sha !== expectedHead) {
      throw new HostError(
        "invalid",
        `the head of pull request ${number} is ${String(pull.head?.sha)}, not ${expectedHead}; no automatic merge is turned on`,
      );
    }
    if (typeof pull.node_id !== "string" || pull.node_id === "") {
      throw new HostError(
        "failed",
        `GitHub's answer for pull request ${number} has no node_id`,
      );
    }
    // expectedHeadOid makes GitHub itself refuse a head that moved after the read above.
    const data = await this.#client.graphql<{
      enablePullRequestAutoMerge?: {
        pullRequest?: {
          number?: unknown;
          autoMergeRequest?: { mergeMethod?: unknown } | null;
        } | null;
      } | null;
    }>("enablePullRequestAutoMerge", AUTO_MERGE_MUTATION, {
      pullRequestId: pull.node_id,
      expectedHeadOid: expectedHead,
    });
    const answer = data.enablePullRequestAutoMerge?.pullRequest;
    if (
      answer?.number !== number ||
      answer.autoMergeRequest?.mergeMethod !== "SQUASH"
    ) {
      throw new HostError(
        "failed",
        `GitHub's answer to enablePullRequestAutoMerge does not show a squash automatic merge on pull request ${number}`,
      );
    }
  }

  async mayBypassRules(pullRequestId: string): Promise<boolean | null> {
    const number = this.#digits(pullRequestId, "pull request");
    const data = await this.#client.graphql<{
      repository?: {
        pullRequest?: {
          number?: unknown;
          viewerCanMergeAsAdmin?: unknown;
        } | null;
      } | null;
    }>("viewerCanMergeAsAdmin", BYPASS_QUERY, {
      owner: this.#owner,
      name: this.#repo,
      number,
    });
    const pull = data.repository?.pullRequest;
    if (pull?.number !== number) {
      throw new HostError(
        "failed",
        `GitHub's answer to viewerCanMergeAsAdmin is not about pull request ${number}`,
      );
    }
    const may = pull.viewerCanMergeAsAdmin;
    return typeof may === "boolean" ? may : null;
  }

  async mergePullRequest(
    pullRequestId: string,
    expectedHead: string,
    text: MergeText,
  ): Promise<MergeAnswer> {
    this.#commit(expectedHead);
    const number = this.#digits(pullRequestId, "pull request");
    // REST "Merge a pull request" (docs.github.com): `sha` is the "SHA that pull request head must
    // match to allow merge"; 200 "if merge was successful", 405 "if merge cannot be performed",
    // 409 "if sha was provided and pull request head did not match".
    const path = `${this.#repoPath()}/pulls/${number}/merge`;
    const answer = await this.#client.send("PUT", path, {
      sha: expectedHead,
      merge_method: "squash",
      // The commit's subject lands on the default branch, where GitHub reads closing keywords.
      commit_title: closesNothing(text.title),
      commit_message: text.message,
    });
    if (answer.status === 409) return { kind: "moved" };
    if (answer.status === 405) {
      return {
        kind: "refused",
        said: messageOf(answer.data) ?? "GitHub answered 405 without a message",
      };
    }
    this.#client.check("PUT", path, answer);
    if ((answer.data as { merged?: unknown } | null)?.merged !== true) {
      throw new HostError(
        "failed",
        `GitHub's answer to PUT ${path} does not say that the pull request is merged`,
      );
    }
    return { kind: "merged" };
  }

  async commentsSince(
    pullRequestId: string,
    since: string,
  ): Promise<PullRequestComment[]> {
    const from = Date.parse(since);
    if (Number.isNaN(from)) {
      throw new HostError("invalid", `${JSON.stringify(since)} is not a time`);
    }
    const number = this.#digits(pullRequestId, "pull request");
    await this.#readPull(number);
    // GitHub gives a comment's time in whole seconds, so the bound is the second of `since`.
    const second = wholeSecond(from);
    // GitHub's `since` gives what was "updated after the given time" (REST "List issue
    // comments"): it filters on the last update, and whether "after" is strict is not
    // documented. Asking from one second earlier loses no comment of the bound's second; the
    // page only narrows, and the time each comment was written decides.
    const asked = new Date(second - 1000).toISOString().replace(".000Z", "Z");
    const comments = await this.#client.list<GitHubComment>(
      `${this.#repoPath()}/issues/${number}/comments?since=${encodeURIComponent(asked)}`,
    );
    const kept: PullRequestComment[] = [];
    for (const comment of comments) {
      const at = comment.created_at;
      const login = comment.user?.login;
      if (
        !Number.isSafeInteger(comment.id) ||
        typeof at !== "string" ||
        Number.isNaN(Date.parse(at)) ||
        typeof comment.body !== "string" ||
        (login !== undefined && typeof login !== "string")
      ) {
        throw new HostError(
          "failed",
          `GitHub listed a comment on pull request ${number} without its identifier, time or text`,
        );
      }
      if (wholeSecond(Date.parse(at)) < second) continue;
      kept.push({
        id: String(comment.id),
        author: typeof login === "string" && login !== "ghost" ? login : null,
        at,
        text: comment.body,
      });
    }
    return kept;
  }

  async requiredChecks(
    pullRequestId: string,
    commit: string,
  ): Promise<Check[]> {
    this.#commit(commit);
    const number = this.#digits(pullRequestId, "pull request");
    // What isRequired answers for a number that names no pull request is not documented; the
    // read makes such a number fail "not-found" first.
    await this.#readPull(number);
    return [...(await this.#latestRequired(number, commit)).values()]
      .map(({ check }) => check)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async requiredCheckNames(branch: string): Promise<string[]> {
    const names = new Set<string>();
    const data = await this.#client.graphql<{
      repository?: {
        ref?: {
          refUpdateRule?: { requiredStatusCheckContexts?: unknown } | null;
        } | null;
      } | null;
    }>("requiredStatusCheckContexts", REQUIRED_NAMES_QUERY, {
      owner: this.#owner,
      repo: this.#repo,
      ref: `refs/heads/${branch}`,
    });
    const ref = data.repository?.ref;
    if (ref === null || ref === undefined) {
      throw new HostError(
        "not-found",
        `No branch ${branch} in ${this.#owner}/${this.#repo}`,
      );
    }
    const branchRule: unknown = ref.refUpdateRule;
    let contexts: unknown = null;
    if (branchRule !== null) {
      if (
        typeof branchRule !== "object" ||
        Array.isArray(branchRule) ||
        !("requiredStatusCheckContexts" in branchRule)
      ) {
        throw new HostError(
          "failed",
          `GitHub's answer for the required checks of ${branch} holds neither the rule of the branch nor null`,
        );
      }
      contexts = branchRule.requiredStatusCheckContexts;
    }
    if (contexts !== null) {
      if (
        !Array.isArray(contexts) ||
        contexts.some((name) => typeof name !== "string" || name === "")
      ) {
        throw new HostError(
          "failed",
          `GitHub's answer for the required checks of ${branch} holds no list of names`,
        );
      }
      for (const name of contexts as string[]) names.add(name);
    }
    // REST "Get rules for a branch": every rule of the rulesets that apply, paged.
    for (let page = 1; ; page += 1) {
      const path = `${this.#repoPath()}/rules/branches/${encodeURIComponent(branch)}?per_page=100&page=${page}`;
      const rules = await this.#client.call<unknown>("GET", path);
      if (!Array.isArray(rules)) {
        throw new HostError(
          "failed",
          `GitHub's answer to GET ${path} is not a list`,
        );
      }
      for (const rule of rules as Array<{
        type?: unknown;
        parameters?: { required_status_checks?: unknown } | null;
      } | null>) {
        if (
          rule === null ||
          typeof rule !== "object" ||
          typeof rule.type !== "string"
        ) {
          throw new HostError(
            "failed",
            `GitHub's answer to GET ${path} holds a rule without its type`,
          );
        }
        if (rule.type !== "required_status_checks") continue;
        const required = rule.parameters?.required_status_checks;
        if (!Array.isArray(required)) {
          throw new HostError(
            "failed",
            `GitHub's answer to GET ${path} holds a required_status_checks rule without its list`,
          );
        }
        for (const entry of required as Array<{ context?: unknown }>) {
          if (typeof entry?.context !== "string" || entry.context === "") {
            throw new HostError(
              "failed",
              `GitHub's answer to GET ${path} holds a required check without its name`,
            );
          }
          names.add(entry.context);
        }
      }
      if (rules.length < 100) break;
    }
    return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async dismissVerdict(
    pullRequestId: string,
    commit: string,
    identity: string,
    message: string,
  ): Promise<Review | null> {
    this.#commit(commit);
    if (message.trim() === "") {
      throw new HostError(
        "invalid",
        "GitHub dismisses a review only with a message; nothing is sent",
      );
    }
    const number = this.#digits(pullRequestId, "pull request");
    const latest = await this.#latestVerdict(number, commit, identity);
    if (latest === null) return null;
    const { raw, review } = latest;
    const id = raw.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id)) {
      throw new HostError(
        "failed",
        `GitHub listed the review of ${commit} on pull request ${number} without its identifier, so it cannot be dismissed`,
      );
    }
    // REST "Dismiss a review for a pull request": PUT .../reviews/{review_id}/dismissals with a
    // message and the event DISMISS; it answers with the review.
    const path = `${this.#repoPath()}/pulls/${number}/reviews/${id}/dismissals`;
    const answer = await this.#client.call<GitHubReview>("PUT", path, {
      message,
      event: "DISMISS",
    });
    if (answer.id !== id || answer.state !== "DISMISSED") {
      throw new HostError(
        "failed",
        `GitHub's answer to PUT ${path} does not show review ${id} dismissed; look at the reviews of pull request ${number}, it may still stand`,
      );
    }
    return review;
  }

  async checkLog(
    pullRequestId: string,
    commit: string,
    name: string,
    maxBytes: number,
  ): Promise<CheckLog | null> {
    this.#commit(commit);
    if (name === "" || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new HostError(
        "invalid",
        `a check's log needs a name and a size of at least 1 byte, got ${JSON.stringify(name)} and ${maxBytes}`,
      );
    }
    const number = this.#digits(pullRequestId, "pull request");
    await this.#readPull(number);
    const latest = (await this.#latestRequired(number, commit)).get(name);
    // A commit status, or a check run no workflow run belongs to, has no log on GitHub.
    if (latest?.run == null) return null;
    const { workflowRun, checkRun } = latest.run;
    const job = await this.#jobOf(workflowRun, checkRun);
    // REST "Download job logs for a workflow run": 302 Found, and "Look for Location: in the
    // response header to find the URL for the download", a link that "expires after 1 minute".
    const path = `${this.#repoPath()}/actions/jobs/${job}/logs`;
    const answer = await this.#client.send("GET", path);
    // A log that is gone (GitHub keeps logs for a time the repository sets) is no log.
    if (answer.status === 404 || answer.status === 410) return null;
    if (answer.status !== 302 || answer.location === null) {
      this.#client.check("GET", path, answer);
      throw new HostError(
        "failed",
        `GitHub answered ${answer.status} to GET ${path} without the link to the log`,
      );
    }
    const log = await this.#client.download(
      answer.location,
      `the log of job ${job}`,
    );
    return logEnd(log, maxBytes);
  }

  /** The job of workflow run `run` whose check run is `checkRun`, from the run's latest jobs. */
  async #jobOf(run: number, checkRun: number): Promise<number> {
    const wanted = `${this.#client.apiUrl}${this.#repoPath()}/check-runs/${checkRun}`;
    // REST "List jobs for a workflow run": `filter=latest` is the run's most recent execution;
    // each job names its check run in `check_run_url`.
    for (let page = 1; ; page += 1) {
      const path = `${this.#repoPath()}/actions/runs/${run}/jobs?filter=latest&per_page=100&page=${page}`;
      const data = await this.#client.call<{ jobs?: unknown }>("GET", path);
      if (!Array.isArray(data?.jobs)) {
        throw new HostError(
          "failed",
          `GitHub's answer to GET ${path} holds no list of jobs`,
        );
      }
      const jobs = data.jobs as GitHubJob[];
      const job = jobs.find(
        (candidate) =>
          typeof candidate.check_run_url === "string" &&
          candidate.check_run_url.toLowerCase() === wanted.toLowerCase(),
      );
      if (job !== undefined) {
        if (typeof job.id !== "number" || !Number.isSafeInteger(job.id)) {
          throw new HostError(
            "failed",
            `GitHub listed the job of check run ${checkRun} without its identifier`,
          );
        }
        return job.id;
      }
      if (jobs.length < 100) {
        throw new HostError(
          "failed",
          `workflow run ${run} lists no job whose check run is ${checkRun}`,
        );
      }
    }
  }

  /** The latest run of each required check on the commit, by name, from every page. */
  async #latestRequired(
    number: number,
    commit: string,
  ): Promise<Map<string, LatestCheck>> {
    const latest = new Map<string, LatestCheck>();
    let after: string | null = null;
    for (;;) {
      const data: ChecksAnswer = await this.#client.graphql<ChecksAnswer>(
        "WinchRequiredChecks",
        REQUIRED_CHECKS_QUERY,
        { owner: this.#owner, repo: this.#repo, commit, number, after },
      );
      const object = data.repository?.object;
      if (object === null || object === undefined) {
        throw new HostError(
          "not-found",
          `No commit ${commit} in ${this.#owner}/${this.#repo}`,
        );
      }
      if (object.__typename !== "Commit") {
        throw new HostError("not-found", `${commit} names no commit`);
      }
      const rollup = object.statusCheckRollup;
      // A commit nothing reported on has no rollup.
      if (rollup === null) break;
      const contexts = rollup?.contexts;
      if (
        typeof contexts !== "object" ||
        contexts === null ||
        !Array.isArray(contexts.nodes)
      ) {
        throw new HostError(
          "failed",
          `GitHub's answer for the checks of ${commit} holds no list`,
        );
      }
      for (const node of contexts.nodes as unknown[]) {
        const seen = this.#check(node);
        if (seen === null) {
          throw new HostError(
            "failed",
            `GitHub's answer for the checks of ${commit} holds a check without its name, result or time`,
          );
        }
        if (!seen.required) continue;
        // A run again of a check reports under the same name; the latest decides, as in
        // `gh pr checks`, whatever order GitHub lists them in.
        const known = latest.get(seen.check.name);
        if (known === undefined || seen.at >= known.at) {
          latest.set(seen.check.name, {
            at: seen.at,
            check: seen.check,
            run: seen.run,
          });
        }
      }
      const page = contexts.pageInfo;
      if (page?.hasNextPage !== true) break;
      if (typeof page.endCursor !== "string") {
        throw new HostError(
          "failed",
          `GitHub's answer for the checks of ${commit} has a next page without a cursor`,
        );
      }
      after = page.endCursor;
    }
    return latest;
  }

  /**
   * A check run or a commit status of the rollup, with the time that ranks its runs, or null
   * when it lacks what is read.
   */
  #check(value: unknown): {
    check: Check;
    required: boolean;
    at: number;
    run: RunOf | null;
  } | null {
    if (typeof value !== "object" || value === null) return null;
    const node = value as RollupNode;
    if (typeof node.isRequired !== "boolean") return null;
    const link = (field: unknown) =>
      typeof field === "string" && field !== "" ? field : null;
    if (
      node.__typename === "CheckRun" &&
      typeof node.name === "string" &&
      typeof node.status === "string"
    ) {
      // A run not started yet is a run again waiting, so it is the latest: the check is pending
      // until it ends. A run that ended without a start (cancelled while queued) ranks before
      // every started run, as in `gh pr checks`, which takes a missing start as the zero time
      // (cli/cli, pkg/cmd/pr/checks/aggregate.go, eliminateDuplicates).
      const at =
        node.startedAt === null
          ? node.status === "COMPLETED"
            ? Number.NEGATIVE_INFINITY
            : Number.POSITIVE_INFINITY
          : typeof node.startedAt === "string"
            ? Date.parse(node.startedAt)
            : Number.NaN;
      if (Number.isNaN(at)) return null;
      const checkRun = node.databaseId;
      const workflowRun = node.checkSuite?.workflowRun?.databaseId;
      return {
        required: node.isRequired,
        at,
        run:
          typeof checkRun === "number" &&
          Number.isSafeInteger(checkRun) &&
          typeof workflowRun === "number" &&
          Number.isSafeInteger(workflowRun)
            ? { checkRun, workflowRun }
            : null,
        check: {
          name: node.name,
          conclusion: checkRunConclusion(node.status, node.conclusion),
          link: link(node.detailsUrl) ?? link(node.permalink),
        },
      };
    }
    if (
      node.__typename === "StatusContext" &&
      typeof node.context === "string" &&
      typeof node.state === "string" &&
      typeof node.createdAt === "string" &&
      !Number.isNaN(Date.parse(node.createdAt))
    ) {
      return {
        required: node.isRequired,
        at: Date.parse(node.createdAt),
        run: null,
        check: {
          name: node.context,
          conclusion: statusConclusion(node.state),
          link: link(node.targetUrl),
        },
      };
    }
    return null;
  }

  #review(review: GitHubReview): Review | null {
    const verdict = (Object.keys(REVIEW) as Verdict[]).find(
      (key) => REVIEW[key].state === review.state,
    );
    const author = review.user?.login;
    if (
      verdict === undefined ||
      typeof review.commit_id !== "string" ||
      typeof author !== "string" ||
      typeof review.submitted_at !== "string" ||
      typeof review.body !== "string"
    ) {
      return null;
    }
    return {
      verdict,
      commit: review.commit_id,
      author,
      at: review.submitted_at,
      body: review.body,
    };
  }

  /** The pull request with this number, read from GitHub, when the answer names it. */
  async #readPull(number: number): Promise<GitHubPull> {
    const path = `${this.#repoPath()}/pulls/${number}`;
    const pull = await this.#client.call<GitHubPull>("GET", path);
    if (
      pull.number !== number ||
      this.#client.numberAt(pull.url, this.#owner, this.#repo, "pulls") !==
        number
    ) {
      throw new HostError(
        "not-found",
        `GitHub answered GET ${path} with another pull request (${String(pull.url ?? "no url")})`,
      );
    }
    return pull;
  }

  #commit(commit: string): void {
    if (!COMMIT.test(commit)) {
      throw new HostError(
        "invalid",
        `${JSON.stringify(commit)} is not a commit: 40 lowercase hexadecimal digits`,
      );
    }
  }

  #fullName(): string {
    return `${this.#owner}/${this.#repo}`.toLowerCase();
  }

  /** The pull request an answer names, when it is the one asked for. */
  #checked(
    pull: GitHubPull,
    branch: string,
    base: string,
    request: string,
  ): PullRequest {
    const number = pull.number;
    const fullName = `${this.#owner}/${this.#repo}`.toLowerCase();
    const headRepo = pull.head?.repo?.full_name;
    const ok =
      typeof number === "number" &&
      Number.isSafeInteger(number) &&
      number > 0 &&
      this.#client.numberAt(pull.url, this.#owner, this.#repo, "pulls") ===
        number &&
      this.#isWebUrl(pull.html_url, number) &&
      pull.state === "open" &&
      pull.head?.ref === branch &&
      typeof headRepo === "string" &&
      headRepo.toLowerCase() === fullName &&
      pull.base?.ref === base;
    if (!ok) {
      throw new HostError(
        "not-found",
        `GitHub answered ${request} with a pull request that is not the open one from ${fullName}:${branch} into ${base} (${String(pull.html_url ?? pull.url ?? "no url")})`,
      );
    }
    return { id: String(number), url: pull.html_url as string };
  }

  #isWebUrl(url: unknown, number: number): boolean {
    if (typeof url !== "string") return false;
    const expected = `${this.#webUrl}/${this.#owner}/${this.#repo}/pull/${number}`;
    return url.toLowerCase() === expected.toLowerCase();
  }

  #digits(id: string, what: string): number {
    if (!/^\d+$/.test(id)) {
      throw new HostError(
        "not-found",
        `No ${what} ${JSON.stringify(id)}: identifiers here are numbers`,
      );
    }
    return Number(id);
  }

  #repoPath(): string {
    return `/repos/${this.#owner}/${this.#repo}`;
  }
}
