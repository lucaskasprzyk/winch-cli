import { createHash } from "node:crypto";
import { renderMarkdown } from "../content/markdown.ts";
import { type FetchLike, GitHubClient, messageOf } from "../github/client.ts";
import {
  type CloseResult,
  type EventContent,
  eventComment,
  type Item,
  type ItemComment,
  type ItemRef,
  type ItemToOpen,
  isListed,
  type OpenedOnce,
  type PullRequestLink,
  SIGNALS,
  type SignalMap,
  type SignalName,
  type SignalOrigin,
  type StateContent,
  sameActor,
  type Tracker,
  TrackerError,
} from "./contract.ts";

export {
  type FetchLike,
  TOKEN_VARIABLES,
  tokenTarget,
} from "../github/client.ts";

export interface GitHubTrackerOptions {
  owner: string;
  repo: string;
  signals: SignalMap;
  /** Where the token is read from; defaults to the process environment. */
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  apiUrl?: string;
  webUrl?: string;
}

const PAGE_SIZE = 100;
const EDITED_AT_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { nameWithOwner issue(number: $number) { number lastEditedAt } } }";
// GitHub shows the events of a deleted account under this placeholder login, which names nobody.
const DELETED_ACCOUNT = "ghost";
/** One of the labels GitHub gives a new repository. */
const BUG_LABEL = "bug";

interface GitHubLabel {
  name: string;
}

interface GitHubIssue {
  number: number;
  url?: string;
  title: string;
  body: string | null;
  state: "open" | "closed";
  labels: Array<GitHubLabel | string>;
  pull_request?: unknown;
  user?: { login: string } | null;
  created_at?: string;
}

interface GitHubEvent {
  event: string;
  actor: { login: string } | null;
  created_at: string;
  label?: GitHubLabel;
}

interface GitHubComment {
  id: number;
  issue_url?: string;
  user?: { login: string } | null;
  created_at?: string;
  body?: string | null;
}

interface EditedAtAnswer {
  repository?: {
    nameWithOwner?: string;
    issue?: { number?: number; lastEditedAt?: string | null } | null;
  } | null;
}

interface GitHubPull {
  number?: number;
  url?: string;
  body: string | null;
  base?: { ref?: string; repo?: { default_branch?: string } };
}

export class GitHubTracker implements Tracker {
  readonly #owner: string;
  readonly #repo: string;
  readonly #labels: Record<SignalName, string>;
  readonly #client: GitHubClient;
  readonly #webUrl: string;

  constructor(options: GitHubTrackerOptions) {
    this.#owner = options.owner;
    this.#repo = options.repo;
    this.#labels = labelsFor(options.signals);
    this.#client = new GitHubClient({
      env: options.env ?? process.env,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
      error: (kind, message) => new TrackerError(kind, message),
    });
    this.#webUrl = (options.webUrl ?? "https://github.com").replace(/\/$/, "");
  }

  async read(ref: ItemRef): Promise<Item> {
    const issue = await this.#issue(ref);
    const body = issue.body ?? "";
    const names = labelNames(issue);
    return {
      ref: String(issue.number),
      title: issue.title,
      description: body,
      descriptionRevision: `sha256:${createHash("sha256").update(body).digest("hex")}`,
      closed: issue.state === "closed",
      // GitHub keeps labels on a closed item; they no longer mean anything.
      signals:
        issue.state === "closed"
          ? []
          : SIGNALS.filter((signal) => names.has(this.#labels[signal])),
    };
  }

  async signalOrigin(
    ref: ItemRef,
    signal: SignalName,
  ): Promise<SignalOrigin | null> {
    const issue = await this.#issue(ref);
    const label = this.#labels[signal];
    // The labels say whether the signal is set now, as for `read`; the events only say who set
    // it, and their history can disagree with the labels.
    if (issue.state === "closed" || !labelNames(issue).has(label)) return null;
    const number = issue.number;
    let origin: SignalOrigin | null = null;
    for (let page = 1; ; page += 1) {
      const events = await this.#call<GitHubEvent[]>(
        "GET",
        `${this.#repoPath()}/issues/${number}/events?per_page=${PAGE_SIZE}&page=${page}`,
      );
      for (const event of events) {
        if (event.label?.name !== label) continue;
        if (event.event === "labeled") {
          origin = { actor: actorOf(event.actor), at: event.created_at };
        } else if (event.event === "unlabeled") {
          origin = null;
        }
      }
      if (events.length < PAGE_SIZE) return origin;
    }
  }

  async signalSetAt(ref: ItemRef, signal: SignalName): Promise<string | null> {
    return (await this.signalOrigin(ref, signal))?.at ?? null;
  }

  async commentsSince(
    ref: ItemRef,
    since: string,
    listed: readonly string[],
  ): Promise<ItemComment[]> {
    const from = Date.parse(since);
    if (Number.isNaN(from)) {
      throw new TrackerError("invalid", `Not a time: ${JSON.stringify(since)}`);
    }
    const { number } = await this.#issue(ref);
    // GitHub gives a comment's time in whole seconds, so the bound is the second of `since`, as
    // for the code host's comments.
    const second = Math.floor(from / 1000) * 1000;
    // GitHub's `since` filters on the last update and does not say whether "after" is strict.
    // Asked one second earlier it only narrows the pages; when a comment was written decides.
    const asked = new Date(second - 1000).toISOString().replace(".000Z", "Z");
    const path = `${this.#repoPath()}/issues/${number}/comments?since=${encodeURIComponent(asked)}`;
    const answer = await this.#client.list<GitHubComment>(path, PAGE_SIZE);
    const comments: ItemComment[] = [];
    for (const comment of answer) {
      if (
        !Number.isSafeInteger(comment.id) ||
        comment.id <= 0 ||
        this.#numberIn(comment.issue_url, "issues") !== number
      ) {
        throw new TrackerError(
          "failed",
          `GitHub's answer to GET ${path} holds a comment that is not one of item ${number}`,
        );
      }
      const at = comment.created_at;
      if (typeof at !== "string" || Number.isNaN(Date.parse(at))) {
        throw new TrackerError(
          "failed",
          `GitHub's answer to GET ${path} holds comment ${comment.id} of item ${number}, whose created_at is missing or not a time`,
        );
      }
      if (Date.parse(at) < second) continue;
      const actor = actorOf(comment.user);
      comments.push({
        id: String(comment.id),
        actor,
        at,
        text: comment.body ?? "",
        listed: isListed(actor, listed),
      });
    }
    // GitHub lists comments by ascending identifier; the time decides the order the contract
    // promises, and the sort keeps that order between comments of the same second.
    return comments.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  async descriptionEditedAt(ref: ItemRef): Promise<string | null> {
    const operation = `the last edit of the description of item ${ref}`;
    const { number } = await this.#issue(ref);
    // GraphQL, because no REST answer, timeline or event tells a description edit apart: REST
    // updated_at moves on a label and a comment too (docs/architecture.md, "Tracker adapter").
    // The REST read refused a missing item already; one deleted between the two reads comes
    // back as a GraphQL error, which the client makes `failed`.
    const answer = await this.#client.graphql<EditedAtAnswer>(
      operation,
      EDITED_AT_QUERY,
      { owner: this.#owner, name: this.#repo, number },
    );
    const repository = answer.repository;
    const issue = repository?.issue;
    if (
      typeof repository?.nameWithOwner !== "string" ||
      repository.nameWithOwner.toLowerCase() !==
        `${this.#owner}/${this.#repo}`.toLowerCase() ||
      issue?.number !== number
    ) {
      throw new TrackerError(
        "not-found",
        `GitHub answered ${operation} for another item (${repository?.nameWithOwner ?? "no repository"}#${issue?.number ?? "none"})`,
      );
    }
    const editedAt = issue.lastEditedAt;
    if (editedAt === null) return null;
    if (typeof editedAt !== "string" || Number.isNaN(Date.parse(editedAt))) {
      throw new TrackerError(
        "failed",
        `GitHub answered ${operation} with no time`,
      );
    }
    return editedAt;
  }

  async setSignal(ref: ItemRef, signal: SignalName): Promise<void> {
    const { number } = await this.#issue(ref);
    await this.#call("POST", `${this.#repoPath()}/issues/${number}/labels`, {
      labels: [this.#labels[signal]],
    });
  }

  async clearSignal(ref: ItemRef, signal: SignalName): Promise<void> {
    const { number } = await this.#issue(ref);
    const path = `${this.#repoPath()}/issues/${number}/labels/${encodeURIComponent(this.#labels[signal])}`;
    const response = await this.#client.send("DELETE", path);
    // The same 404 means "no such item" too; only GitHub's message tells the two apart.
    if (
      response.status === 404 &&
      messageOf(response.data) === "Label does not exist"
    ) {
      return;
    }
    this.#client.check("DELETE", path, response);
  }

  async writeStateComment(
    ref: ItemRef,
    content: StateContent,
    commentId: string | null,
  ): Promise<string> {
    const body = renderMarkdown(content);
    const notHere = new TrackerError(
      "not-found",
      `No comment ${JSON.stringify(commentId)} on item ${ref}`,
    );
    if (commentId !== null && !/^\d+$/.test(commentId)) throw notHere;
    const { number } = await this.#issue(ref);
    if (commentId === null) return this.#postComment(number, body);
    const path = `${this.#repoPath()}/issues/comments/${commentId}`;
    // The endpoint takes the comment identifier alone, so a stored identifier of another
    // item would overwrite that item's comment.
    const current = await this.#call<GitHubComment>("GET", path);
    if (
      String(current.id) !== commentId ||
      this.#numberIn(current.issue_url, "issues") !== number
    ) {
      throw notHere;
    }
    await this.#call("PATCH", path, { body });
    return commentId;
  }

  async postEvent(ref: ItemRef, event: EventContent): Promise<string> {
    const { number } = await this.#issue(ref);
    return this.#postComment(number, renderMarkdown(eventComment(event)));
  }

  async linkPullRequest(
    ref: ItemRef,
    pullRequest: PullRequestLink,
    checkBody?: (body: string) => void,
  ): Promise<void> {
    const target = this.#parsePullRequestUrl(pullRequest.url);
    const { number } = await this.#issue(ref);
    const sameRepo =
      target.owner.toLowerCase() === this.#owner.toLowerCase() &&
      target.repo.toLowerCase() === this.#repo.toLowerCase();
    const fullReference = `${this.#owner}/${this.#repo}#${number}`;
    const accepted = sameRepo ? [`#${number}`, fullReference] : [fullReference];
    const path = `/repos/${target.owner}/${target.repo}/pulls/${target.number}`;
    const pull = await this.#call<GitHubPull>("GET", path);
    // The body read here is written back to the pull request asked for, so it must be that one.
    if (
      pull.number !== target.number ||
      this.#client.numberAt(pull.url, target.owner, target.repo, "pulls") !==
        target.number
    ) {
      throw new TrackerError(
        "not-found",
        `GitHub answered GET ${path} with another pull request (${pull.url ?? "no url"})`,
      );
    }
    const base = pull.base?.ref;
    const defaultBranch = pull.base?.repo?.default_branch;
    if (base === undefined || defaultBranch === undefined) {
      throw new TrackerError(
        "failed",
        `GitHub's answer to GET ${path} names no base branch or no default branch`,
      );
    }
    // GitHub acts on a closing keyword only in a pull request into the default branch.
    if (base !== defaultBranch) {
      throw new TrackerError(
        "invalid",
        `${pullRequest.url} targets ${base}, not the default branch ${defaultBranch}, so its merge would not close item ${ref}`,
      );
    }
    const body = pull.body ?? "";
    if (accepted.some((reference) => closesReference(body, reference))) return;
    // A closing keyword in the pull request is what GitHub shows as the item's linked
    // pull request; closeIfOpen covers a merge that does not trigger it.
    const line = `Closes ${accepted[0]}`;
    const trimmed = body.trimEnd();
    const linked = trimmed === "" ? line : `${trimmed}\n\n${line}`;
    checkBody?.(linked);
    await this.#call("PATCH", path, { body: linked });
  }

  async closeIfOpen(ref: ItemRef): Promise<CloseResult> {
    const issue = await this.#issue(ref);
    if (issue.state === "closed") return "already-closed";
    await this.#call("PATCH", `${this.#repoPath()}/issues/${issue.number}`, {
      state: "closed",
      state_reason: "completed",
    });
    return "closed";
  }

  async openItem(item: ItemToOpen, once?: OpenedOnce): Promise<ItemRef> {
    const opened = once === undefined ? null : await this.#opened(item, once);
    if (opened !== null) return String(opened);
    const path = `${this.#repoPath()}/issues`;
    const issue = await this.#call<GitHubIssue>("POST", path, {
      title: item.title,
      body: item.description,
      ...(item.bug ? { labels: [BUG_LABEL] } : {}),
    });
    if (!this.#isHere(issue)) {
      throw new TrackerError(
        "failed",
        `GitHub's answer to POST ${path} names no item of ${this.#owner}/${this.#repo} (${issue?.url ?? "no url"}), though one may have been opened`,
      );
    }
    return String(issue.number);
  }

  /** The number of the item `once` describes, or null when there is none. */
  async #opened(item: ItemToOpen, once: OpenedOnce): Promise<number | null> {
    if (once.key === "" || !item.description.includes(once.key)) {
      throw new TrackerError(
        "invalid",
        `The description does not hold the key ${JSON.stringify(once.key)}, so the item could not be found again`,
      );
    }
    const from = Date.parse(once.since);
    if (Number.isNaN(from)) {
      throw new TrackerError(
        "invalid",
        `Not a time: ${JSON.stringify(once.since)}`,
      );
    }
    const second = Math.floor(from / 1000) * 1000;
    // As for comments: `since` filters on the last update and only narrows the pages. The list,
    // not the search, whose index lags behind what was just written; in the order of creation,
    // so that an item written meanwhile moves none to a page already read.
    const asked = new Date(second - 1000).toISOString().replace(".000Z", "Z");
    const path = `${this.#repoPath()}/issues?state=all&sort=created&direction=asc&since=${encodeURIComponent(asked)}`;
    for (const issue of await this.#client.list<GitHubIssue>(path, PAGE_SIZE)) {
      // GitHub lists pull requests too; they are not items.
      if (issue.pull_request !== undefined && issue.pull_request !== null) {
        continue;
      }
      const at = Date.parse(issue.created_at ?? "");
      if (!this.#isHere(issue) || Number.isNaN(at)) {
        throw new TrackerError(
          "failed",
          `GitHub's answer to GET ${path} holds an item without its number, its url in this repository or its time`,
        );
      }
      const actor = actorOf(issue.user);
      if (
        at >= second &&
        actor !== null &&
        sameActor(actor, once.by) &&
        (issue.body ?? "").includes(once.key)
      ) {
        return issue.number;
      }
    }
    return null;
  }

  /** Whether an answer names an item of this repository by a number its URL agrees with. */
  #isHere(issue: GitHubIssue | null): boolean {
    return (
      Number.isSafeInteger(issue?.number) &&
      (issue?.number ?? 0) > 0 &&
      this.#numberIn(issue?.url, "issues") === issue?.number
    );
  }

  async #issue(ref: ItemRef): Promise<GitHubIssue> {
    const asked = this.#number(ref);
    const issue = await this.#call<GitHubIssue>(
      "GET",
      `${this.#repoPath()}/issues/${asked}`,
    );
    // Every write goes to the number it is given, so an answer for another item (one that
    // moved, or a repository that was renamed) must stop here rather than redirect the write.
    if (
      issue.number !== asked ||
      this.#numberIn(issue.url, "issues") !== asked
    ) {
      throw new TrackerError(
        "not-found",
        `No item ${ref} in ${this.#owner}/${this.#repo}: GitHub answered with item ${issue.number} at ${issue.url ?? "no url"}, so the item moved or the repository was renamed`,
      );
    }
    // GitHub serves pull requests from the same endpoint; they are not items.
    if (issue.pull_request !== undefined && issue.pull_request !== null) {
      throw new TrackerError(
        "not-found",
        `No item ${ref}: it is a pull request`,
      );
    }
    return issue;
  }

  async #postComment(number: number, body: string): Promise<string> {
    const path = `${this.#repoPath()}/issues/${number}/comments`;
    const comment = await this.#call<GitHubComment>("POST", path, { body });
    // The caller stores the identifier and overwrites by it later, so it must name this comment.
    if (
      !Number.isSafeInteger(comment.id) ||
      comment.id <= 0 ||
      this.#numberIn(comment.issue_url, "issues") !== number
    ) {
      throw new TrackerError(
        "failed",
        `GitHub's answer to POST ${path} names no comment on item ${number}`,
      );
    }
    return String(comment.id);
  }

  #numberIn(url: string | undefined, kind: "issues" | "pulls"): number | null {
    return this.#client.numberAt(url, this.#owner, this.#repo, kind);
  }

  #number(ref: ItemRef): number {
    const match = /^#?(\d+)$/.exec(ref.trim());
    if (match?.[1] === undefined) {
      throw new TrackerError(
        "not-found",
        `No item ${JSON.stringify(ref)}: references here are numbers`,
      );
    }
    return Number(match[1]);
  }

  #parsePullRequestUrl(url: string): {
    owner: string;
    repo: string;
    number: number;
  } {
    const prefix = `${this.#webUrl}/`;
    const match = url.startsWith(prefix)
      ? /^([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(
          url.slice(prefix.length),
        )
      : null;
    if (
      match?.[1] === undefined ||
      match[2] === undefined ||
      match[3] === undefined
    ) {
      throw new TrackerError(
        "invalid",
        `Not a pull request on ${this.#webUrl}: ${url}`,
      );
    }
    return { owner: match[1], repo: match[2], number: Number(match[3]) };
  }

  #repoPath(): string {
    return `/repos/${this.#owner}/${this.#repo}`;
  }

  #call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    return this.#client.call<T>(method, path, body);
  }
}

/** The login, or null for none and for `ghost`, GitHub's stand-in for a deleted account. */
function actorOf(user: { login: string } | null | undefined): string | null {
  const login = user?.login ?? "";
  return login === "" || login === DELETED_ACCOUNT ? null : login;
}

function labelNames(issue: GitHubIssue): Set<string> {
  return new Set(
    issue.labels.map((label) =>
      typeof label === "string" ? label : label.name,
    ),
  );
}

function labelsFor(signals: SignalMap): Record<SignalName, string> {
  const labels = {} as Record<SignalName, string>;
  for (const signal of SIGNALS) {
    const mapping = signals[signal];
    if (!("label" in mapping)) {
      throw new TrackerError(
        "invalid",
        `GitHub Issues has no statuses: map the signal ${signal} to { label: ... }`,
      );
    }
    labels[signal] = mapping.label;
  }
  return labels;
}

const CLOSING_KEYWORDS = "(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)";

function closesReference(body: string, reference: string): boolean {
  const escaped = reference.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(
    String.raw`(?:^|[^\w/])${CLOSING_KEYWORDS}:?\s+${escaped}(?!\d)`,
    "i",
  ).test(body);
}
