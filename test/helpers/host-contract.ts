import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CommentContent } from "../../src/content/model.ts";
import {
  type Check,
  type CodeHost,
  HostError,
  type Verdict,
} from "../../src/host/contract.ts";

/**
 * What the code host contract suite needs around a host. Arrangements stand for what people and
 * other programs do on the host between two calls; a host whose answers come from a recording
 * has them in the recording already and may do nothing.
 */
export interface HostHarness {
  /** The host under test, acting as `identity`. */
  host: CodeHost;
  identity: string;
  /** Another account that reviews too. */
  otherIdentity: string;
  /** An open pull request from a branch of this repository. */
  open: { id: string; head: string; base: string };
  merged: { id: string; head: string; base: string; mergeCommit: string };
  /** Closed without a merge. */
  closed: { id: string; head: string; base: string };
  /** Open, from a branch of another repository. */
  fork: { id: string; head: string; base: string };
  missing: string;
  /** The commit `push` moves the open pull request's head to. */
  pushed: string;
  push(): Promise<void>;
  /** `otherIdentity` publishes a review of the open pull request on `commit`. */
  reviewByOther(verdict: Verdict, commit: string): Promise<void>;
  /** A person writes a comment on the open pull request at `at`; gives its identifier. */
  addComment(author: string | null, at: string, text: string): Promise<string>;
  /** A person dismisses the latest review of `identity` on the open pull request. */
  dismiss(): Promise<void>;
  /** Checks report on `commit` of the open pull request, in this order. */
  reportChecks(
    commit: string,
    checks: Array<Check & { required: boolean; log?: string }>,
  ): Promise<void>;
  /** The host's rules require checks of these names on the branch of the open pull request. */
  requireNames(names: string[]): Promise<void>;
  /** The time the host gives the next comment it writes. */
  writeTime: string;
  /** The most rendered bytes the host takes in a review's body (`commentFits`). */
  commentLimit: number;
  /** The body, as the host keeps it, that the host's rendering of the content gives. */
  render(content: CommentContent): string;
  /** How many reviews the host under test published. */
  published(): Promise<number>;
  /** The automatic merge on the pull request `id`, or null when none is turned on. */
  autoMerge(id: string): Promise<{ method: "squash"; head: string } | null>;
  /** The host's rules refuse the next merge, with these words. */
  refuseMerge(said: string): Promise<void>;
  /** Whether `identity` may bypass the host's rules; null when the host does not say. */
  setBypass(may: boolean | null): Promise<void>;
  /** Called after each test: a recording must have been used up. */
  finish(): void;
}

export const HOST_CONTRACT_TESTS = [
  "state-open",
  "state-merged",
  "state-closed",
  "state-fork",
  "state-missing",
  "review-head",
  "review-at-limit",
  "review-not-head",
  "verdict-other-commit",
  "verdict-latest",
  "verdict-dismissed",
  "verdict-identity-case",
  "inputs-first",
  "auto-merge",
  "auto-merge-moved",
  "auto-merge-closed",
  "bypass-no",
  "bypass-yes",
  "bypass-unknown",
  "merge",
  "merge-moved",
  "merge-refused",
  "merge-closed",
  "merge-missing",
  "comments-since",
  "comments-since-fraction",
  "checks",
  "checks-none",
  "required-names",
  "required-names-none",
  "dismiss-verdict",
  "check-log",
] as const;
export type HostContractTest = (typeof HOST_CONTRACT_TESTS)[number];

export type HostHarnessFactory = (
  test: HostContractTest,
) => HostHarness | Promise<HostHarness>;

export const REVIEW_BODY: CommentContent = {
  title: "Code review, round 1",
  fields: [{ name: "Verdict", value: "approve" }],
  sections: [{ heading: "Findings", lines: ["none"] }],
};

export const COMMENT: CommentContent = {
  title: "Metrics for 6",
  fields: [{ name: "Attempts", value: "1" }],
  sections: [],
};

/**
 * The times of the comments `comments-since` arranges, in order; it asks with the third, so the
 * second is one second before the time.
 */
export const COMMENT_TIMES = [
  "2026-12-01T10:00:00Z",
  "2026-12-01T10:00:59Z",
  "2026-12-01T10:01:00Z",
  "2026-12-01T10:02:00Z",
] as const;

/**
 * A review body whose rendering, by `render`, has exactly `bytes` bytes. The line holds as many
 * whole `unit`s as fit, and `a` for the rest.
 */
export function bodyOfBytes(
  bytes: number,
  render: (content: CommentContent) => string,
  unit = "a",
): CommentContent {
  const withLine = (line: string): CommentContent => ({
    ...REVIEW_BODY,
    sections: [{ heading: "Findings", lines: [line] }],
  });
  const base = Buffer.byteLength(render(withLine("")));
  const room = bytes - base;
  const units = Math.floor(room / Buffer.byteLength(unit));
  const filler = room - units * Buffer.byteLength(unit);
  const body = withLine(unit.repeat(units) + "a".repeat(filler));
  assert.equal(Buffer.byteLength(render(body)), bytes);
  return body;
}

/** The times `comments-since-fraction` arranges, and the `since` it asks with. */
export const FRACTION = {
  before: "2026-12-01T10:00:59Z",
  same: "2026-12-01T10:01:00Z",
  since: "2026-12-01T10:01:00.500Z",
} as const;

/** Names that are not a commit as the host names one: short, upper case, a path. */
export const NOT_COMMITS = (head: string) => [
  head.slice(0, 7),
  head.toUpperCase(),
  "../7",
];

/** The branch of the open pull request of the harnesses. */
const BRANCH = "winch/6-run-one-step";

/** The text of the merge commit the cases ask for (#176); the recorded requests carry it. */
export const MERGE_TEXT = {
  title: "Run one step (#7)",
  message: "Item 6, merged by winch after the approve. See the pull request.",
};

export const CHECK_LINK = "https://ci.example/runs/";

/** The log `check-log` arranges for its failed check: 44 bytes, the cross 3 of them. */
export const CHECK_LOG = "npm run check\n\u2717 greets: expected 2, got 3\n";

async function rejectsWith(
  promise: Promise<unknown>,
  kind: HostError["kind"],
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(
      error instanceof HostError,
      `expected a HostError, got ${String(error)}`,
    );
    assert.equal(error.kind, kind);
    return true;
  });
}

const CASES: Record<
  HostContractTest,
  [string, (h: HostHarness) => Promise<void>]
> = {
  "state-open": [
    "gives an open pull request's head, base, no merge commit and no fork",
    async (h) => {
      assert.deepEqual(await h.host.pullRequestState(h.open.id), {
        status: "open",
        head: h.open.head,
        base: h.open.base,
        mergeCommit: null,
        fromFork: false,
      });
    },
  ],
  "state-merged": [
    "gives a merged pull request as merged, with the commit its merge made",
    async (h) => {
      assert.deepEqual(await h.host.pullRequestState(h.merged.id), {
        status: "merged",
        head: h.merged.head,
        base: h.merged.base,
        mergeCommit: h.merged.mergeCommit,
        fromFork: false,
      });
    },
  ],
  "state-closed": [
    "gives a pull request closed without a merge as closed, with no merge commit",
    async (h) => {
      assert.deepEqual(await h.host.pullRequestState(h.closed.id), {
        status: "closed",
        head: h.closed.head,
        base: h.closed.base,
        mergeCommit: null,
        fromFork: false,
      });
    },
  ],
  "state-fork": [
    "says that a pull request's branch lives in a fork",
    async (h) => {
      assert.deepEqual(await h.host.pullRequestState(h.fork.id), {
        status: "open",
        head: h.fork.head,
        base: h.fork.base,
        mergeCommit: null,
        fromFork: true,
      });
    },
  ],
  "state-missing": [
    "fails with not-found for an identifier that names no pull request",
    async (h) => {
      await rejectsWith(h.host.pullRequestState(h.missing), "not-found");
    },
  ],
  "review-head": [
    "publishes a review pinned to the head under its own identity, and reads it back as the verdict",
    async (h) => {
      const review = await h.host.submitReview(
        h.open.id,
        h.open.head,
        "approve",
        REVIEW_BODY,
      );
      assert.equal(review.verdict, "approve");
      assert.equal(review.commit, h.open.head);
      assert.equal(review.author, h.identity);
      assert.equal(review.body, h.render(REVIEW_BODY));
      assert.ok(!Number.isNaN(Date.parse(review.at)), review.at);
      assert.deepEqual(
        await h.host.verdictFor(h.open.id, h.open.head, h.identity),
        review,
      );
      assert.equal(await h.published(), 1);
    },
  ],
  "review-at-limit": [
    "publishes a review body of exactly the limit, in ASCII and in three-byte characters, and refuses one byte more",
    async (h) => {
      const ascii = bodyOfBytes(h.commentLimit, h.render);
      const wide = bodyOfBytes(h.commentLimit, h.render, "€");
      const tooWide = bodyOfBytes(h.commentLimit + 1, h.render, "€");
      for (const body of [ascii, wide]) {
        const review = await h.host.submitReview(
          h.open.id,
          h.open.head,
          "approve",
          body,
        );
        assert.equal(review.body, h.render(body));
        assert.equal(Buffer.byteLength(review.body), h.commentLimit);
      }
      assert.equal(await h.published(), 2);
      await rejectsWith(
        h.host.submitReview(h.open.id, h.open.head, "approve", tooWide),
        "invalid",
      );
      assert.equal(await h.published(), 2);
    },
  ],
  "review-not-head": [
    "refuses a review of a commit that is no longer the head, and sends nothing",
    async (h) => {
      await h.push();
      await rejectsWith(
        h.host.submitReview(h.open.id, h.open.head, "approve", REVIEW_BODY),
        "invalid",
      );
      assert.equal(await h.published(), 0);
      assert.equal(
        await h.host.verdictFor(h.open.id, h.open.head, h.identity),
        null,
      );
    },
  ],
  "verdict-other-commit": [
    "gives the verdict for a commit, never one on another commit, also when that one is newer",
    async (h) => {
      const approve = await h.host.submitReview(
        h.open.id,
        h.open.head,
        "approve",
        REVIEW_BODY,
      );
      await h.push();
      const changes = await h.host.submitReview(
        h.open.id,
        h.pushed,
        "request-changes",
        REVIEW_BODY,
      );
      await h.reviewByOther("request-changes", h.open.head);
      assert.deepEqual(
        await h.host.verdictFor(h.open.id, h.open.head, h.identity),
        approve,
      );
      assert.deepEqual(
        await h.host.verdictFor(h.open.id, h.pushed, h.identity),
        changes,
      );
      const other = await h.host.verdictFor(
        h.open.id,
        h.open.head,
        h.otherIdentity,
      );
      assert.equal(other?.verdict, "request-changes");
      assert.equal(other?.author, h.otherIdentity);
    },
  ],
  "verdict-latest": [
    "gives the latest of several verdicts on the commit, and null for a commit without one",
    async (h) => {
      await h.host.submitReview(
        h.open.id,
        h.open.head,
        "request-changes",
        REVIEW_BODY,
      );
      const approve = await h.host.submitReview(
        h.open.id,
        h.open.head,
        "approve",
        REVIEW_BODY,
      );
      assert.deepEqual(
        await h.host.verdictFor(h.open.id, h.open.head, h.identity),
        approve,
      );
      assert.equal(
        await h.host.verdictFor(h.open.id, h.pushed, h.identity),
        null,
      );
    },
  ],
  "verdict-dismissed": [
    "gives no verdict when the latest review on the commit was dismissed, also with an earlier one standing",
    async (h) => {
      await h.host.submitReview(h.open.id, h.open.head, "approve", REVIEW_BODY);
      await h.host.submitReview(h.open.id, h.open.head, "approve", REVIEW_BODY);
      await h.dismiss();
      assert.equal(
        await h.host.verdictFor(h.open.id, h.open.head, h.identity),
        null,
      );
    },
  ],
  "verdict-identity-case": [
    "matches the identity of a verdict without case",
    async (h) => {
      const review = await h.host.submitReview(
        h.open.id,
        h.open.head,
        "approve",
        REVIEW_BODY,
      );
      assert.notEqual(h.identity.toUpperCase(), h.identity);
      assert.deepEqual(
        await h.host.verdictFor(
          h.open.id,
          h.open.head,
          h.identity.toUpperCase(),
        ),
        review,
      );
    },
  ],
  "inputs-first": [
    "refuses a commit that is not 40 lowercase hexadecimal digits, a time that is none and a review body over the limit, before it looks at the pull request, and sends nothing",
    async (h) => {
      const tooLong = bodyOfBytes(h.commentLimit + 1, h.render);
      assert.ok(!h.host.commentFits(tooLong));
      assert.ok(h.host.commentFits(bodyOfBytes(h.commentLimit, h.render)));
      // An identifier no host gives: the inputs are refused before its form is.
      for (const id of [h.open.id, h.missing, "no-such-pull"]) {
        await rejectsWith(
          h.host.submitReview(id, h.open.head, "approve", tooLong),
          "invalid",
        );
        for (const commit of NOT_COMMITS(h.open.head)) {
          await rejectsWith(
            h.host.submitReview(id, commit, "approve", REVIEW_BODY),
            "invalid",
          );
          await rejectsWith(
            h.host.verdictFor(id, commit, h.identity),
            "invalid",
          );
          await rejectsWith(h.host.enableAutoMerge(id, commit), "invalid");
          await rejectsWith(
            h.host.mergePullRequest(id, commit, MERGE_TEXT),
            "invalid",
          );
          await rejectsWith(h.host.requiredChecks(id, commit), "invalid");
        }
        await rejectsWith(h.host.commentsSince(id, "yesterday"), "invalid");
      }
      assert.equal(await h.published(), 0);
      assert.equal(await h.autoMerge(h.open.id), null);
    },
  ],
  "auto-merge": [
    "turns on the squash automatic merge for the head the caller expects",
    async (h) => {
      await h.host.enableAutoMerge(h.open.id, h.open.head);
      assert.deepEqual(await h.autoMerge(h.open.id), {
        method: "squash",
        head: h.open.head,
      });
    },
  ],
  "auto-merge-moved": [
    "turns on nothing when the head moved away from the commit the caller expects",
    async (h) => {
      await h.push();
      await rejectsWith(
        h.host.enableAutoMerge(h.open.id, h.open.head),
        "invalid",
      );
      assert.equal(await h.autoMerge(h.open.id), null);
    },
  ],
  "auto-merge-closed": [
    "turns on nothing for a pull request that is not open",
    async (h) => {
      await rejectsWith(
        h.host.enableAutoMerge(h.closed.id, h.closed.head),
        "invalid",
      );
      assert.equal(await h.autoMerge(h.closed.id), null);
    },
  ],
  "bypass-no": bypass("says that the account may not bypass the rules", false),
  "bypass-yes": bypass("says that the account may bypass the rules", true),
  "bypass-unknown": bypass(
    "gives no answer for one when the host does not say whether the account may bypass the rules",
    null,
  ),
  merge: [
    "merges the head the caller expects",
    async (h) => {
      assert.deepEqual(
        await h.host.mergePullRequest(h.open.id, h.open.head, MERGE_TEXT),
        { kind: "merged" },
      );
      const state = await h.host.pullRequestState(h.open.id);
      assert.equal(state.status, "merged");
      assert.equal(state.head, h.open.head);
    },
  ],
  "merge-moved": [
    "merges nothing when the head moved away from the commit the caller expects",
    async (h) => {
      await h.push();
      assert.deepEqual(
        await h.host.mergePullRequest(h.open.id, h.open.head, MERGE_TEXT),
        { kind: "moved" },
      );
      const state = await h.host.pullRequestState(h.open.id);
      assert.equal(state.status, "open");
      assert.equal(state.head, h.pushed);
    },
  ],
  "merge-refused": [
    "merges nothing when the host's rules refuse it, and gives the host's words",
    async (h) => {
      const said = "At least 1 approving review is required";
      await h.refuseMerge(said);
      assert.deepEqual(
        await h.host.mergePullRequest(h.open.id, h.open.head, MERGE_TEXT),
        { kind: "refused", said },
      );
      assert.equal((await h.host.pullRequestState(h.open.id)).status, "open");
    },
  ],
  "merge-closed": [
    "refuses to merge a pull request that is not open",
    async (h) => {
      const answer = await h.host.mergePullRequest(
        h.closed.id,
        h.closed.head,
        MERGE_TEXT,
      );
      assert.equal(answer.kind, "refused");
      assert.equal(
        (await h.host.pullRequestState(h.closed.id)).status,
        "closed",
      );
    },
  ],
  "merge-missing": [
    "fails for a pull request that does not exist",
    async (h) => {
      await rejectsWith(
        h.host.mergePullRequest(h.missing, h.open.head, MERGE_TEXT),
        "not-found",
      );
    },
  ],
  "comments-since": [
    "gives the comments written since a time, oldest first, with author, time and text",
    async (h) => {
      const [first, justBefore, second, third] = COMMENT_TIMES;
      await h.addComment("alice", first, "Before the review.");
      await h.addComment("carol", justBefore, "One second too early.");
      const bob = await h.addComment("bob", second, "/winch fix F2 add a test");
      const gone = await h.addComment(
        null,
        third,
        "From an account that is gone.",
      );
      const own = await h.host.writeComment(h.open.id, COMMENT, null);
      assert.deepEqual(await h.host.commentsSince(h.open.id, second), [
        {
          id: bob,
          author: "bob",
          at: second,
          text: "/winch fix F2 add a test",
        },
        {
          id: gone,
          author: null,
          at: third,
          text: "From an account that is gone.",
        },
        {
          id: own,
          author: h.identity,
          at: h.writeTime,
          text: h.render(COMMENT),
        },
      ]);
      assert.equal(new Set([bob, gone, own]).size, 3);
    },
  ],
  "comments-since-fraction": [
    "keeps a comment of the same second as a time with a fraction, and none of the second before",
    async (h) => {
      await h.addComment("alice", FRACTION.before, "A second too early.");
      const same = await h.addComment("bob", FRACTION.same, "/winch fix F1");
      assert.deepEqual(await h.host.commentsSince(h.open.id, FRACTION.since), [
        { id: same, author: "bob", at: FRACTION.same, text: "/winch fix F1" },
      ]);
    },
  ],
  checks: [
    "gives each required check of a commit with its latest result and its link",
    async (h) => {
      const check = (
        name: string,
        conclusion: Check["conclusion"],
        required: boolean,
      ) => ({ name, conclusion, link: `${CHECK_LINK}${name}`, required });
      await h.reportChecks(h.pushed, [check("check", "failure", true)]);
      await h.reportChecks(h.open.head, [
        check("check", "failure", true),
        check("lint", "failure", true),
        check("e2e", "pending", true),
        check("coverage", "failure", false),
        check("check", "success", true),
      ]);
      assert.deepEqual(await h.host.requiredChecks(h.open.id, h.open.head), [
        { name: "check", conclusion: "success", link: `${CHECK_LINK}check` },
        { name: "e2e", conclusion: "pending", link: `${CHECK_LINK}e2e` },
        { name: "lint", conclusion: "failure", link: `${CHECK_LINK}lint` },
      ]);
    },
  ],
  "checks-none": [
    "gives no checks for a commit nothing reported on",
    async (h) => {
      assert.deepEqual(await h.host.requiredChecks(h.open.id, h.pushed), []);
    },
  ],
  "required-names": [
    "gives the names the rules require on a branch sorted and once each, reported or not",
    async (h) => {
      // The recording holds a branch protection rule with `lint` and `check`, and a ruleset
      // with `e2e` and `check`.
      await h.requireNames(["lint", "e2e", "check", "check"]);
      assert.deepEqual(await h.host.requiredCheckNames(BRANCH), [
        "check",
        "e2e",
        "lint",
      ]);
    },
  ],
  "required-names-none": [
    "gives no name for a branch no rule covers",
    async (h) => {
      assert.deepEqual(await h.host.requiredCheckNames(BRANCH), []);
    },
  ],
  "dismiss-verdict": [
    "dismisses the verdict for a commit once, and refuses an empty message before sending anything",
    async (h) => {
      await rejectsWith(
        h.host.dismissVerdict(h.open.id, h.open.head, h.identity, " "),
        "invalid",
      );
      await rejectsWith(
        h.host.dismissVerdict(h.missing, "not a commit", h.identity, "moved"),
        "invalid",
      );
      const review = await h.host.submitReview(
        h.open.id,
        h.open.head,
        "approve",
        REVIEW_BODY,
      );
      assert.deepEqual(
        await h.host.dismissVerdict(
          h.open.id,
          h.open.head,
          h.identity,
          "The head moved while this approval was published.",
        ),
        review,
      );
      assert.equal(
        await h.host.verdictFor(h.open.id, h.open.head, h.identity),
        null,
      );
      assert.equal(
        await h.host.dismissVerdict(
          h.open.id,
          h.open.head,
          h.identity,
          "Again.",
        ),
        null,
      );
    },
  ],
  "check-log": [
    "gives the end of a required check's log, cut between characters, and none for a check without one",
    async (h) => {
      for (const [name, bytes] of [
        ["", 10],
        ["check", 0],
        ["check", 1.5],
      ] as const) {
        await rejectsWith(
          h.host.checkLog(h.open.id, h.open.head, name, bytes),
          "invalid",
        );
      }
      await rejectsWith(
        h.host.checkLog(h.missing, "not a commit", "check", 10),
        "invalid",
      );
      await h.reportChecks(h.open.head, [
        {
          name: "check",
          conclusion: "failure",
          link: `${CHECK_LINK}check`,
          required: true,
          log: CHECK_LOG,
        },
        {
          name: "e2e",
          conclusion: "failure",
          link: `${CHECK_LINK}e2e`,
          required: true,
        },
      ]);
      assert.deepEqual(
        await h.host.checkLog(h.open.id, h.open.head, "check", 4096),
        { text: CHECK_LOG, cut: false },
      );
      // 29 bytes from the end start inside the cross, so the text starts after it.
      assert.deepEqual(
        await h.host.checkLog(h.open.id, h.open.head, "check", 29),
        { text: " greets: expected 2, got 3\n", cut: true },
      );
      assert.equal(
        await h.host.checkLog(h.open.id, h.open.head, "e2e", 4096),
        null,
      );
      assert.equal(
        await h.host.checkLog(h.open.id, h.open.head, "none", 4096),
        null,
      );
    },
  ],
};

/** Runs the whole contract against the host that `make` builds, one fresh harness per test. */
export function hostContract(name: string, make: HostHarnessFactory): void {
  describe(`code host contract: ${name}`, () => {
    for (const test of HOST_CONTRACT_TESTS) {
      const [title, body] = CASES[test];
      it(title, async () => {
        const harness = await make(test);
        await body(harness);
        harness.finish();
      });
    }
  });
}

function bypass(
  name: string,
  may: boolean | null,
): [string, (h: HostHarness) => Promise<void>] {
  return [
    name,
    async (h) => {
      await h.setBypass(may);
      assert.equal(await h.host.mayBypassRules(h.open.id), may);
    },
  ];
}
