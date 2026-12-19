import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { renderMarkdown } from "../src/content/markdown.ts";
import type { CommentContent } from "../src/content/model.ts";
import { HostError } from "../src/host/contract.ts";
import {
  AUTO_MERGE_MUTATION,
  BODY_LIMIT,
  closesNothing,
  GitHubHost,
  LINK_ROOM,
  pullRequestMarkdown,
  REQUIRED_CHECKS_QUERY,
  REQUIRED_NAMES_QUERY,
} from "../src/host/github.ts";
import { closings, NO_REFERENCE, WITHOUT_SPACE } from "./helpers/closing.ts";
import {
  type RecordedExchange,
  RecordedFetch,
} from "./helpers/recorded-fetch.ts";

// Shaped after real answers of GitHub's REST API (a pull request of this repository read with
// GET); the comment answers follow GitHub's reference, no real one being at hand.
const ANSWERS = JSON.parse(
  readFileSync(
    new URL("fixtures/github/publish.json", import.meta.url),
    "utf8",
  ),
) as Record<string, Record<string, unknown>>;
const PULL = ANSWERS["pull-linked"] as Record<string, unknown>;
const COMMENT = ANSWERS["metrics-comment"] as Record<string, unknown>;
const TOKEN = "test-token-not-real";
const LIST =
  "/repos/acme/widgets/pulls?state=open&head=acme%3Awinch%2F6-run-one-step&base=main&per_page=100";
const BRANCH = "winch/6-run-one-step";
const CONTENT: CommentContent = {
  title: "Metrics for 6",
  fields: [{ name: "Attempts", value: "1" }],
  sections: [],
};

function host(exchanges: RecordedExchange[]) {
  const player = new RecordedFetch(exchanges, {
    apiUrl: "https://api.github.com",
    token: TOKEN,
  });
  const github = new GitHubHost({
    owner: "acme",
    repo: "widgets",
    env: { GITHUB_TOKEN: TOKEN },
    fetch: player.fetch,
  });
  return { github, player };
}

function isHostError(kind: HostError["kind"], pattern?: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof HostError, String(error));
    assert.equal(error.kind, kind);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  };
}

function list(...pulls: unknown[]): RecordedExchange {
  return {
    request: { method: "GET", path: LIST },
    response: { status: 200, body: pulls },
  };
}

const readPull: RecordedExchange = {
  request: { method: "GET", path: "/repos/acme/widgets/pulls/7" },
  response: { status: 200, body: PULL },
};

describe("GitHub pull requests: finding the open one", () => {
  it("finds the open pull request from the branch into the base", async () => {
    const { github, player } = host([list(PULL)]);
    assert.deepEqual(await github.findOpenPullRequest(BRANCH, "main"), {
      id: "7",
      url: "https://github.com/acme/widgets/pull/7",
    });
    player.assertDone();
  });

  it("answers null when there is none", async () => {
    const { github, player } = host([list()]);
    assert.equal(await github.findOpenPullRequest(BRANCH, "main"), null);
    player.assertDone();
  });

  const head = PULL.head as Record<string, unknown>;
  for (const [what, pull] of [
    ["another branch", { ...PULL, head: { ...head, ref: "winch/7-other" } }],
    [
      "a fork's branch",
      { ...PULL, head: { ...head, repo: { full_name: "mallory/widgets" } } },
    ],
    ["a deleted fork", { ...PULL, head: { ...head, repo: null } }],
    ["another base", { ...PULL, base: { ref: "develop" } }],
    ["a closed one", { ...PULL, state: "closed" }],
    ["another number in its URL", { ...PULL, number: 8 }],
    [
      "an API URL on another host",
      { ...PULL, url: "https://evil.example/repos/acme/widgets/pulls/7" },
    ],
    [
      "a web URL on another host",
      { ...PULL, html_url: "https://evil.example/acme/widgets/pull/7" },
    ],
    [
      "another repository",
      {
        ...PULL,
        url: "https://api.github.com/repos/acme/gadgets/pulls/7",
        html_url: "https://github.com/acme/gadgets/pull/7",
      },
    ],
  ] as const) {
    it(`refuses an answer that names ${what}`, async () => {
      const { github, player } = host([list(pull)]);
      await assert.rejects(
        github.findOpenPullRequest(BRANCH, "main"),
        isHostError(
          "not-found",
          /is not the open one from acme\/widgets:winch\/6-run-one-step into main/,
        ),
      );
      player.assertDone();
    });
  }

  it("refuses to choose between two open pull requests", async () => {
    const { github } = host([
      list(PULL, {
        ...PULL,
        number: 8,
        url: "https://api.github.com/repos/acme/widgets/pulls/8",
        html_url: "https://github.com/acme/widgets/pull/8",
      }),
    ]);
    await assert.rejects(
      github.findOpenPullRequest(BRANCH, "main"),
      isHostError("failed", /more than one open pull request/),
    );
  });

  it("follows no redirect and names where it pointed", async () => {
    const { github } = host([
      {
        request: { method: "GET", path: LIST },
        response: {
          status: 301,
          headers: { location: "https://api.github.com/repositories/42/pulls" },
        },
      },
    ]);
    await assert.rejects(
      github.findOpenPullRequest(BRANCH, "main"),
      isHostError(
        "not-found",
        /301 .*: it moved to https:\/\/api\.github\.com\/repositories\/42\/pulls, as after a transfer or a repository rename, and winch follows no redirect/,
      ),
    );
  });
});

describe("GitHub pull requests: opening one", () => {
  it("opens it from the branch into the base with the rendered body", async () => {
    const body: CommentContent = {
      title: "Run one step",
      fields: [{ name: "Item", value: "6" }],
      sections: [],
    };
    const { github, player } = host([
      {
        request: {
          method: "POST",
          path: "/repos/acme/widgets/pulls",
          body: {
            title: "Run one step @octocat",
            head: BRANCH,
            base: "main",
            body: renderMarkdown(body),
          },
        },
        response: { status: 201, body: ANSWERS["pull-opened"] },
      },
    ]);
    assert.deepEqual(
      await github.openPullRequest({
        branch: BRANCH,
        base: "main",
        title: "Run one step @octocat",
        body,
      }),
      { id: "7", url: "https://github.com/acme/widgets/pull/7" },
    );
    player.assertDone();
  });

  it("refuses an answer for another branch", async () => {
    const head = PULL.head as Record<string, unknown>;
    const { github } = host([
      {
        request: {
          method: "POST",
          path: "/repos/acme/widgets/pulls",
          check: () => {},
        },
        response: {
          status: 201,
          body: { ...PULL, head: { ...head, ref: "winch/7-other" } },
        },
      },
    ]);
    await assert.rejects(
      github.openPullRequest({
        branch: BRANCH,
        base: "main",
        title: "t",
        body: CONTENT,
      }),
      isHostError("not-found"),
    );
  });

  it("reports GitHub's refusal as failed, with its message and without the token", async () => {
    const { github } = host([
      {
        request: {
          method: "POST",
          path: "/repos/acme/widgets/pulls",
          check: () => {},
        },
        response: { status: 422, body: { message: "Validation Failed" } },
      },
    ]);
    await assert.rejects(
      github.openPullRequest({
        branch: BRANCH,
        base: "main",
        title: "t",
        body: CONTENT,
      }),
      (error: unknown) => {
        isHostError("failed", /422 .*Validation Failed/)(error);
        assert.doesNotMatch((error as Error).message, new RegExp(TOKEN));
        return true;
      },
    );
  });
});

describe("GitHub pull requests: a body closes nothing but the item (#44)", () => {
  // Every form of docs.github.com, "Linking a pull request to an issue": the nine keywords, in
  // any case, with or without a colon, before a number, another repository's number, GH-<n> and
  // an issue's URL.
  const CLOSING = [
    "Fixes #3",
    "fix #3",
    "FIXED: #3",
    "Closes acme/other#4",
    "close: #4",
    "closed GH-5",
    "Resolves https://github.com/acme/widgets/issues/5",
    "resolve #6",
    "Resolved:\t#6",
    "prefixes #8",
    ...WITHOUT_SPACE,
  ];

  it("puts each closing keyword a reference follows in quotes, in every string of the body, and changes nothing else", () => {
    for (const text of CLOSING) {
      const kept = closesNothing(text);
      assert.deepEqual(closings(text).length, 1, text);
      assert.deepEqual(closings(kept), [], kept);
      assert.equal(kept.replaceAll('"', ""), text);
      assert.equal(closesNothing(kept), kept);
    }
    // Paths, branches and addresses that hold a keyword and a digit but no reference stay.
    for (const text of NO_REFERENCE) {
      assert.equal(closesNothing(text), text);
      assert.deepEqual(closings(text), [], text);
    }
    // Prose without a reference is left as written.
    assert.equal(
      closesNothing("This fixes the test; it closes the gap."),
      "This fixes the test; it closes the gap.",
    );
    const body = pullRequestMarkdown({
      title: CLOSING[0] as string,
      fields: [{ name: "Fixes #9", value: CLOSING[1] as string }],
      sections: [
        {
          heading: "Closes #10",
          lines: CLOSING,
          table: { columns: ["fixes #11"], rows: [["resolved #12"]] },
        },
        { heading: "Folded", lines: ["closes #13"], collapsed: true },
      ],
    });
    assert.deepEqual(closings(body), [], body);
    assert.match(body, /^- "Fixes" \\#3$/m);
  });

  it("sends the body and the title with the keywords quoted, since a squash merge makes the title the commit's subject", async () => {
    const body: CommentContent = {
      title: "Run one step",
      fields: [],
      sections: [{ heading: "Phase 1", lines: ["Fixes #3"] }],
    };
    const { github, player } = host([
      {
        request: {
          method: "POST",
          path: "/repos/acme/widgets/pulls",
          check: (sent) => {
            const text = (sent as { body: string }).body;
            assert.equal(
              (sent as { title: string }).title,
              '"Fixes" #12 crash in run one step',
            );
            assert.match(text, /^- "Fixes" \\#3$/m);
            assert.deepEqual(closings(text), []);
          },
        },
        response: { status: 201, body: ANSWERS["pull-opened"] },
      },
    ]);
    await github.openPullRequest({
      branch: BRANCH,
      base: "main",
      title: "Fixes #12 crash in run one step",
      body,
    });
    player.assertDone();
  });
});

describe("GitHub pull requests: the size of a body (#44)", () => {
  /** A body whose rendering has exactly `bytes` UTF-8 bytes. */
  function bodyOf(bytes: number): CommentContent {
    const empty: CommentContent = { title: "T", fields: [], sections: [] };
    const base = Buffer.byteLength(pullRequestMarkdown(empty));
    return { ...empty, title: `T${"a".repeat(bytes - base)}` };
  }

  it("takes a body up to the limit less the room for the link, counted in UTF-8 bytes", () => {
    const { github } = host([]);
    const most = BODY_LIMIT - LINK_ROOM;
    assert.equal(Buffer.byteLength(pullRequestMarkdown(bodyOf(most))), most);
    assert.equal(github.pullRequestBodyFits(bodyOf(most)), true);
    assert.equal(github.pullRequestBodyFits(bodyOf(most + 1)), false);
    // Three bytes, one character: the count is never below the characters GitHub counts.
    const wide: CommentContent = {
      title: "€".repeat(Math.ceil(most / 3)),
      fields: [],
      sections: [],
    };
    assert.equal(github.pullRequestBodyFits(wide), false);
  });

  it("counts the quotes it puts around closing keywords: a body that fits only without them does not fit", () => {
    const { github } = host([]);
    const most = BODY_LIMIT - LINK_ROOM;
    const keyword = "Fixes #3";
    const empty: CommentContent = {
      title: "T",
      fields: [],
      sections: [{ heading: "Phase 1", lines: [keyword] }],
    };
    const rendered = renderMarkdown(empty);
    const body: CommentContent = {
      ...empty,
      title: `T${"a".repeat(most - Buffer.byteLength(rendered))}`,
    };
    // Rendered as every comment is, it has exactly the most the host takes; with the two
    // quotes the host adds it has two bytes more.
    assert.equal(Buffer.byteLength(renderMarkdown(body)), most);
    assert.equal(Buffer.byteLength(pullRequestMarkdown(body)), most + 2);
    assert.equal(github.pullRequestBodyFits(body), false);
  });

  it("refuses to open a pull request with a body above it, and sends nothing", async () => {
    const { github, player } = host([]);
    await assert.rejects(
      github.openPullRequest({
        branch: BRANCH,
        base: "main",
        title: "Run one step",
        body: bodyOf(BODY_LIMIT),
      }),
      isHostError(
        "invalid",
        /winch sends at most 64511 bytes, keeping 1024 of its limit of 65535 for the closing link/,
      ),
    );
    assert.equal(player.sent.length, 0);
  });
});

describe("GitHub pull requests: the metrics comment", () => {
  const post: RecordedExchange = {
    request: {
      method: "POST",
      path: "/repos/acme/widgets/issues/7/comments",
      body: { body: renderMarkdown(CONTENT) },
    },
    response: { status: 201, body: COMMENT },
  };
  const readComment: RecordedExchange = {
    request: {
      method: "GET",
      path: "/repos/acme/widgets/issues/comments/3003",
    },
    response: { status: 200, body: COMMENT },
  };
  const patch: RecordedExchange = {
    request: {
      method: "PATCH",
      path: "/repos/acme/widgets/issues/comments/3003",
      body: { body: renderMarkdown(CONTENT) },
    },
    response: { status: 200, body: COMMENT },
  };

  it("creates the comment on the pull request after reading the pull request", async () => {
    const { github, player } = host([readPull, post]);
    assert.equal(await github.writeComment("7", CONTENT, null), "3003");
    player.assertDone();
  });

  it("overwrites the comment it is given after checking that it belongs to the pull request", async () => {
    const { github, player } = host([readPull, readComment, patch]);
    assert.equal(await github.writeComment("7", CONTENT, "3003"), "3003");
    player.assertDone();
  });

  for (const [what, comment] of [
    [
      "another pull request or item",
      {
        ...COMMENT,
        issue_url: "https://api.github.com/repos/acme/widgets/issues/8",
      },
    ],
    [
      "another repository",
      {
        ...COMMENT,
        issue_url: "https://api.github.com/repos/acme/gadgets/issues/7",
      },
    ],
    [
      "another host",
      {
        ...COMMENT,
        issue_url: "https://evil.example/repos/acme/widgets/issues/7",
      },
    ],
    ["another identifier", { ...COMMENT, id: 3004 }],
  ] as const) {
    it(`does not overwrite a comment whose read names ${what}`, async () => {
      const { github, player } = host([
        readPull,
        {
          request: readComment.request,
          response: { status: 200, body: comment },
        },
      ]);
      await assert.rejects(
        github.writeComment("7", CONTENT, "3003"),
        isHostError("not-found", /No comment "3003" on pull request 7/),
      );
      player.assertDone();
    });
  }

  it("writes nothing when the pull request read answers with another pull request", async () => {
    const { github, player } = host([
      {
        request: readPull.request,
        response: {
          status: 200,
          body: {
            ...PULL,
            number: 8,
            url: "https://api.github.com/repos/acme/widgets/pulls/8",
          },
        },
      },
    ]);
    await assert.rejects(
      github.writeComment("7", CONTENT, null),
      isHostError("not-found", /another pull request/),
    );
    player.assertDone();
  });

  it("writes nothing on an item that is not a pull request", async () => {
    const { github, player } = host([
      {
        request: { method: "GET", path: "/repos/acme/widgets/pulls/6" },
        response: { status: 404, body: { message: "Not Found" } },
      },
    ]);
    await assert.rejects(
      github.writeComment("6", CONTENT, null),
      isHostError("not-found"),
    );
    player.assertDone();
  });

  it("refuses a created comment that the answer puts elsewhere", async () => {
    const { github } = host([
      readPull,
      {
        request: post.request,
        response: {
          status: 201,
          body: {
            ...COMMENT,
            issue_url: "https://api.github.com/repos/acme/widgets/issues/8",
          },
        },
      },
    ]);
    await assert.rejects(
      github.writeComment("7", CONTENT, null),
      isHostError("failed"),
    );
  });

  it("refuses an overwrite that GitHub answers with another comment", async () => {
    const { github } = host([
      readPull,
      readComment,
      {
        request: patch.request,
        response: { status: 200, body: { ...COMMENT, id: 3004 } },
      },
    ]);
    await assert.rejects(
      github.writeComment("7", CONTENT, "3003"),
      isHostError("failed"),
    );
  });

  it("treats identifiers that are not numbers as nothing, without a request", async () => {
    const { github, player } = host([]);
    await assert.rejects(
      github.writeComment("seven", CONTENT, null),
      isHostError("not-found"),
    );
    await assert.rejects(
      github.writeComment("7", CONTENT, "../3003"),
      (error: unknown) => error instanceof HostError,
    );
    assert.deepEqual(
      player.sent.map((sent) => sent.path),
      [],
    );
  });
});

describe("GitHub pull requests: the size of a comment (#45)", () => {
  // Content whose rendering has exactly `bytes` bytes: the plain letters are not escaped, so
  // each one adds one byte.
  function sized(bytes: number): CommentContent {
    const filled = (n: number): CommentContent => ({
      ...CONTENT,
      sections: [{ heading: "Review", lines: ["a".repeat(n)] }],
    });
    const base = Buffer.byteLength(renderMarkdown(filled(1)));
    const content = filled(1 + bytes - base);
    assert.equal(Buffer.byteLength(renderMarkdown(content)), bytes);
    return content;
  }

  it("lets a comment of BODY_LIMIT rendered bytes fit, and not one byte more", () => {
    const { github } = host([]);
    assert.equal(BODY_LIMIT, 65535);
    assert.equal(github.commentFits(sized(BODY_LIMIT)), true);
    assert.equal(github.commentFits(sized(BODY_LIMIT + 1)), false);
  });

  it("refuses to write a comment above the limit, without a request", async () => {
    const { github, player } = host([]);
    await assert.rejects(
      github.writeComment("7", sized(BODY_LIMIT + 1), null),
      isHostError(
        "invalid",
        /^the comment has 65536 bytes, and winch sends at most 65535$/,
      ),
    );
    await assert.rejects(
      github.writeComment("7", sized(BODY_LIMIT + 1), "3003"),
      isHostError("invalid"),
    );
    assert.deepEqual(player.sent, []);
  });

  it("writes a comment of exactly the limit", async () => {
    const { github, player } = host([
      readPull,
      {
        request: {
          method: "POST",
          path: "/repos/acme/widgets/issues/7/comments",
          body: { body: renderMarkdown(sized(BODY_LIMIT)) },
        },
        response: { status: 201, body: COMMENT },
      },
    ]);
    assert.equal(
      await github.writeComment("7", sized(BODY_LIMIT), null),
      String(COMMENT.id),
    );
    player.assertDone();
  });
});

describe("GitHub pull requests: setup", () => {
  it("needs a token and an https API, as the tracker adapter does", () => {
    assert.throws(
      () => new GitHubHost({ owner: "acme", repo: "widgets", env: {} }),
      isHostError("invalid", /GITHUB_TOKEN or GH_TOKEN/),
    );
    assert.throws(
      () =>
        new GitHubHost({
          owner: "acme",
          repo: "widgets",
          env: { GH_TOKEN: TOKEN },
          apiUrl: "http://api.example.invalid",
        }),
      isHostError("invalid", /must use https/),
    );
  });
});

describe("GitHub pull requests: a keyword, a colon, white space and a reference other than # (#63)", () => {
  // Documented forms (docs.github.com, "Linking a pull request to an issue": a keyword, its
  // colon, then the reference) that need the white space after the colon to be matched.
  function quotesIt(text: string, keyword: string): void {
    assert.equal(closings(text).length, 1, text);
    const kept = closesNothing(text);
    assert.equal(kept, text.replace(keyword, `"${keyword}"`));
    assert.deepEqual(closings(kept), [], kept);
    const body = pullRequestMarkdown({
      title: "T",
      fields: [],
      sections: [{ heading: "Phase 1", lines: [text] }],
    });
    assert.deepEqual(closings(body), [], body);
  }

  it("quotes Fixes: acme/other#4", () => {
    quotesIt("Fixes: acme/other#4", "Fixes");
  });

  it("quotes closes: GH-5", () => {
    quotesIt("closes: GH-5", "closes");
  });

  it("quotes resolved: <address>", () => {
    quotesIt("resolved: https://github.com/acme/widgets/issues/5", "resolved");
  });
});

const HEAD = "3f2a9c1e7b5d4086a1c2e3f405162738495a6b7c";
const OTHER_COMMIT = "8e4b1d7a2c6f3095b8d0e1f2a3b4c5d6e7f80912";
const REVIEWER = "winch-reviewer[bot]";

function pull7(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    node_id: "PR_kwDOAcme7",
    url: "https://api.github.com/repos/acme/widgets/pulls/7",
    html_url: "https://github.com/acme/widgets/pull/7",
    state: "open",
    merged: false,
    merge_commit_sha: "4e6a8c0e2b4d6018f0a2c4e6a8c0e2b4d6f8a0c2",
    head: {
      ref: BRANCH,
      sha: HEAD,
      repo: { full_name: "acme/widgets" },
    },
    base: { ref: "main", repo: { full_name: "acme/widgets" } },
    ...fields,
  };
}

function read7(fields: Record<string, unknown> = {}): RecordedExchange {
  return {
    request: { method: "GET", path: "/repos/acme/widgets/pulls/7" },
    response: { status: 200, body: pull7(fields) },
  };
}

function review(
  id: number,
  state: string,
  commit: string,
  login = REVIEWER,
): Record<string, unknown> {
  return {
    id,
    user: { login },
    body: "Review",
    state,
    commit_id: commit,
    submitted_at: `2026-12-01T11:00:${String(id % 60).padStart(2, "0")}Z`,
    pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/7",
  };
}

function reviewsPage(page: number, reviews: unknown[]): RecordedExchange {
  return {
    request: {
      method: "GET",
      path: `/repos/acme/widgets/pulls/7/reviews?per_page=100&page=${page}`,
    },
    response: { status: 200, body: reviews },
  };
}

describe("GitHub pull requests: the state (#63)", () => {
  it("takes a deleted fork for a fork", async () => {
    const { github, player } = host([
      read7({ head: { ref: "patch-1", sha: HEAD, repo: null } }),
    ]);
    assert.equal((await github.pullRequestState("7")).fromFork, true);
    player.assertDone();
  });

  it("takes a branch of this repository named in another case for no fork, as GitHub's names have no case", async () => {
    const { github, player } = host([
      read7({
        head: { ref: BRANCH, sha: HEAD, repo: { full_name: "ACME/Widgets" } },
      }),
    ]);
    assert.equal((await github.pullRequestState("7")).fromFork, false);
    player.assertDone();
  });

  it("refuses a merged pull request whose answer names no merge commit", async () => {
    const { github } = host([
      read7({ state: "closed", merged: true, merge_commit_sha: null }),
    ]);
    await assert.rejects(github.pullRequestState("7"), isHostError("failed"));
  });

  it("refuses an answer for another pull request", async () => {
    const { github } = host([
      read7({
        number: 8,
        url: "https://api.github.com/repos/acme/widgets/pulls/8",
      }),
    ]);
    await assert.rejects(
      github.pullRequestState("7"),
      isHostError("not-found", /another pull request/),
    );
  });
});

describe("GitHub pull requests: native reviews (#63)", () => {
  it("sends the commit with the review, so that a head that moves later leaves the review on it", async () => {
    const { github, player } = host([
      read7(),
      {
        request: {
          method: "POST",
          path: "/repos/acme/widgets/pulls/7/reviews",
          body: {
            commit_id: HEAD,
            event: "REQUEST_CHANGES",
            body: renderMarkdown(CONTENT),
          },
        },
        response: {
          status: 200,
          body: { ...review(1, "CHANGES_REQUESTED", HEAD), body: "x" },
        },
      },
    ]);
    const sent = await github.submitReview(
      "7",
      HEAD,
      "request-changes",
      CONTENT,
    );
    assert.equal(sent.verdict, "request-changes");
    player.assertDone();
  });

  it("refuses an answer that names another commit or another verdict", async () => {
    for (const answer of [
      review(1, "APPROVED", OTHER_COMMIT),
      review(1, "COMMENTED", HEAD),
      {
        ...review(1, "APPROVED", HEAD),
        pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/8",
      },
    ]) {
      const { github } = host([
        read7(),
        {
          request: {
            method: "POST",
            path: "/repos/acme/widgets/pulls/7/reviews",
            check: () => {},
          },
          response: { status: 200, body: answer },
        },
      ]);
      await assert.rejects(
        github.submitReview("7", HEAD, "approve", CONTENT),
        isHostError("failed", /one may stand/),
      );
    }
  });

  it("sends nothing for a commit that is not a full commit name or a body above the limit", async () => {
    const { github, player } = host([]);
    for (const commit of [HEAD.slice(0, 7), HEAD.toUpperCase(), "../7"]) {
      await assert.rejects(
        github.submitReview("7", commit, "approve", CONTENT),
        isHostError("invalid", /is not a commit/),
      );
    }
    const long: CommentContent = {
      ...CONTENT,
      sections: [{ heading: "R", lines: ["a".repeat(BODY_LIMIT)] }],
    };
    await assert.rejects(
      github.submitReview("7", HEAD, "approve", long),
      isHostError("invalid", /winch sends at most 65535/),
    );
    assert.deepEqual(player.sent, []);
  });

  it("reads the reviews on every page, the latest last", async () => {
    const first = Array.from({ length: 100 }, (_, index) =>
      review(index + 1, "CHANGES_REQUESTED", HEAD),
    );
    const { github, player } = host([
      reviewsPage(1, first),
      reviewsPage(2, [review(101, "APPROVED", HEAD)]),
    ]);
    assert.equal(
      (await github.verdictFor("7", HEAD, REVIEWER))?.verdict,
      "approve",
    );
    player.assertDone();
  });

  it("gives no verdict when the latest review was dismissed, and a plain comment changes none", async () => {
    const { github } = host([
      reviewsPage(1, [
        review(1, "APPROVED", HEAD),
        review(2, "DISMISSED", HEAD),
      ]),
      reviewsPage(1, [
        review(1, "APPROVED", HEAD),
        review(2, "COMMENTED", HEAD),
        review(3, "PENDING", HEAD),
      ]),
    ]);
    assert.equal(await github.verdictFor("7", HEAD, REVIEWER), null);
    assert.equal(
      (await github.verdictFor("7", HEAD, REVIEWER))?.verdict,
      "approve",
    );
  });

  it("compares the identity without case, as GitHub's logins are", async () => {
    const { github } = host([
      reviewsPage(1, [review(1, "APPROVED", HEAD, "Winch-Reviewer[bot]")]),
    ]);
    assert.equal(
      (await github.verdictFor("7", HEAD, REVIEWER))?.verdict,
      "approve",
    );
  });
});

describe("GitHub pull requests: dismissing a verdict (#67)", () => {
  const DISMISSALS = "/repos/acme/widgets/pulls/7/reviews/3/dismissals";

  it("fails when GitHub's answer does not show the review dismissed, so it may still stand", async () => {
    for (const answer of [
      review(3, "APPROVED", HEAD),
      review(4, "DISMISSED", HEAD),
      { ...review(3, "DISMISSED", HEAD), id: "3" },
    ]) {
      const { github, player } = host([
        reviewsPage(1, [review(3, "APPROVED", HEAD)]),
        {
          request: {
            method: "PUT",
            path: DISMISSALS,
            body: { message: "moved", event: "DISMISS" },
          },
          response: { status: 200, body: answer },
        },
      ]);
      await assert.rejects(
        github.dismissVerdict("7", HEAD, REVIEWER, "moved"),
        isHostError(
          "failed",
          /does not show review 3 dismissed; look at the reviews of pull request 7, it may still stand/,
        ),
      );
      player.assertDone();
    }
  });

  it("sends no dismissal for a listed review without its identifier", async () => {
    const { id: _, ...unnamed } = review(3, "APPROVED", HEAD);
    const { github, player } = host([reviewsPage(1, [unnamed])]);
    await assert.rejects(
      github.dismissVerdict("7", HEAD, REVIEWER, "moved"),
      isHostError(
        "failed",
        /without its identifier, so it cannot be dismissed/,
      ),
    );
    player.assertDone();
  });
});

describe("GitHub pull requests: the automatic merge (#63)", () => {
  function mutation(answer: unknown): RecordedExchange {
    return {
      request: {
        method: "POST",
        path: "/graphql",
        body: {
          query: AUTO_MERGE_MUTATION,
          variables: { pullRequestId: "PR_kwDOAcme7", expectedHeadOid: HEAD },
        },
      },
      response: { status: 200, body: answer },
    };
  }

  it("asks GitHub to refuse a head other than the expected one, for a squash", () => {
    assert.match(AUTO_MERGE_MUTATION, /expectedHeadOid: \$expectedHeadOid/);
    assert.match(AUTO_MERGE_MUTATION, /mergeMethod: SQUASH/);
  });

  it("fails when GitHub answers with errors, as when the head moved after the read", async () => {
    // GitHub's message for a head that moved is not documented; any error fails.
    const { github, player } = host([
      read7(),
      mutation({
        data: { enablePullRequestAutoMerge: null },
        errors: [{ message: "Head sha didn't match expected head sha" }],
      }),
    ]);
    await assert.rejects(
      github.enableAutoMerge("7", HEAD),
      isHostError("failed", /Head sha didn't match/),
    );
    player.assertDone();
  });

  it("fails when the answer shows no squash merge turned on", async () => {
    for (const autoMergeRequest of [null, { mergeMethod: "MERGE" }]) {
      const { github } = host([
        read7(),
        mutation({
          data: {
            enablePullRequestAutoMerge: {
              pullRequest: { number: 7, autoMergeRequest },
            },
          },
        }),
      ]);
      await assert.rejects(
        github.enableAutoMerge("7", HEAD),
        isHostError("failed", /does not show a squash automatic merge/),
      );
    }
  });

  it("refuses GitHub's GraphQL operations on an API address other than GitHub.com's, and sends no GraphQL request", async () => {
    // Enterprise Server answers GraphQL at /api/graphql, not at <REST address>/graphql
    // (docs.github.com, Enterprise Server "Forming calls with GraphQL" and "Getting started with
    // the REST API").
    const apiUrl = "https://ghe.example/api/v3";
    const read = {
      request: { method: "GET", path: "/repos/acme/widgets/pulls/7" },
      response: {
        status: 200,
        body: pull7({ url: `${apiUrl}/repos/acme/widgets/pulls/7` }),
      },
    };
    const player = new RecordedFetch([read, read], { apiUrl, token: TOKEN });
    const github = new GitHubHost({
      owner: "acme",
      repo: "widgets",
      env: { GITHUB_TOKEN: TOKEN },
      fetch: player.fetch,
      apiUrl,
    });
    await assert.rejects(
      github.enableAutoMerge("7", HEAD),
      isHostError("invalid", /only on https:\/\/api\.github\.com/),
    );
    await assert.rejects(
      github.requiredChecks("7", HEAD),
      isHostError("invalid", /only on https:\/\/api\.github\.com/),
    );
    assert.deepEqual(
      player.sent.map((sent) => sent.path),
      ["/repos/acme/widgets/pulls/7", "/repos/acme/widgets/pulls/7"],
    );
  });

  it("turns on nothing for a merged pull request", async () => {
    const { github, player } = host([read7({ state: "closed", merged: true })]);
    await assert.rejects(
      github.enableAutoMerge("7", HEAD),
      isHostError("invalid", /is not open/),
    );
    player.assertDone();
  });
});

describe("GitHub pull requests: comments since a time (#63)", () => {
  it("asks from the second before, and keeps what was written in the second of the time or later, not what was edited since", async () => {
    const { github, player } = host([
      read7(),
      {
        request: {
          method: "GET",
          path: "/repos/acme/widgets/issues/7/comments?since=2026-12-01T10%3A00%3A59Z&per_page=100&page=1",
        },
        response: {
          status: 200,
          body: [
            {
              id: 1,
              user: { login: "alice" },
              created_at: "2026-12-01T09:00:00Z",
              updated_at: "2026-12-01T10:05:00Z",
              body: "Edited after the time",
            },
            {
              id: 2,
              user: { login: "bob" },
              created_at: "2026-12-01T10:01:00Z",
              updated_at: "2026-12-01T10:01:00Z",
              body: "In the same second",
            },
            {
              id: 3,
              user: { login: "carol" },
              created_at: "2026-12-01T10:01:01Z",
              updated_at: "2026-12-01T10:01:01Z",
              body: "Later",
            },
            {
              id: 4,
              user: { login: "dave" },
              created_at: "2026-12-01T10:00:59Z",
              updated_at: "2026-12-01T10:00:59Z",
              body: "The second before",
            },
          ],
        },
      },
    ]);
    assert.deepEqual(
      await github.commentsSince("7", "2026-12-01T10:01:00.500Z"),
      [
        {
          id: "2",
          author: "bob",
          at: "2026-12-01T10:01:00Z",
          text: "In the same second",
        },
        { id: "3", author: "carol", at: "2026-12-01T10:01:01Z", text: "Later" },
      ],
    );
    player.assertDone();
  });

  it("names nobody for a comment of a deleted account, as the contract says (#70)", async () => {
    const comment = (id: number, user: { login: string } | null) => ({
      id,
      user,
      created_at: "2026-12-01T10:01:00Z",
      updated_at: "2026-12-01T10:01:00Z",
      body: "A comment",
    });
    const { github } = host([
      read7(),
      {
        request: {
          method: "GET",
          path: "/repos/acme/widgets/issues/7/comments?since=2026-12-01T10%3A00%3A59Z&per_page=100&page=1",
        },
        response: {
          status: 200,
          body: [
            comment(1, { login: "ghost" }),
            comment(2, null),
            comment(3, { login: "ghostly" }),
          ],
        },
      },
    ]);
    assert.deepEqual(
      (await github.commentsSince("7", "2026-12-01T10:01:00Z")).map(
        ({ author }) => author,
      ),
      [null, null, "ghostly"],
    );
  });

  it("fails on a comment without its identifier", async () => {
    const { github } = host([
      read7(),
      {
        request: {
          method: "GET",
          path: "/repos/acme/widgets/issues/7/comments?since=2026-12-01T10%3A00%3A59Z&per_page=100&page=1",
        },
        response: {
          status: 200,
          body: [
            {
              user: { login: "bob" },
              created_at: "2026-12-01T10:01:00Z",
              body: "No identifier",
            },
          ],
        },
      },
    ]);
    await assert.rejects(
      github.commentsSince("7", "2026-12-01T10:01:00Z"),
      isHostError("failed", /without its identifier, time or text/),
    );
  });

  it("refuses a time it cannot read, without a request", async () => {
    const { github, player } = host([]);
    await assert.rejects(
      github.commentsSince("7", "yesterday"),
      isHostError("invalid"),
    );
    assert.deepEqual(player.sent, []);
  });
});

describe("GitHub pull requests: required checks (#63)", () => {
  function checks(nodes: unknown[]): RecordedExchange {
    return {
      request: {
        method: "POST",
        path: "/graphql",
        body: {
          query: REQUIRED_CHECKS_QUERY,
          variables: {
            owner: "acme",
            repo: "widgets",
            commit: HEAD,
            number: 7,
            after: null,
          },
        },
      },
      response: {
        status: 200,
        body: {
          data: {
            repository: {
              object: {
                __typename: "Commit",
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes,
                  },
                },
              },
            },
          },
        },
      },
    };
  }

  function run(
    name: string,
    status: string,
    conclusion: string | null,
    startedAt: string | null = "2026-12-01T10:00:00Z",
  ) {
    return {
      __typename: "CheckRun",
      name,
      status,
      conclusion,
      detailsUrl: null,
      permalink: `https://github.com/acme/widgets/runs/${name}`,
      startedAt,
      isRequired: true,
    };
  }

  function status(context: string, state: string) {
    return {
      __typename: "StatusContext",
      context,
      state,
      targetUrl: null,
      createdAt: "2026-12-01T10:00:00Z",
      isRequired: true,
    };
  }

  it("asks whether each check is required for this pull request", () => {
    assert.match(
      REQUIRED_CHECKS_QUERY,
      /isRequired\(pullRequestNumber: \$number\)/g,
    );
  });

  it("passes what GitHub's branch protection passes and nothing else", async () => {
    const { github, player } = host([
      read7(),
      checks([
        run("success", "COMPLETED", "SUCCESS"),
        run("neutral", "COMPLETED", "NEUTRAL"),
        run("skipped", "COMPLETED", "SKIPPED"),
        run("failure", "COMPLETED", "FAILURE"),
        run("cancelled", "COMPLETED", "CANCELLED"),
        run("timed-out", "COMPLETED", "TIMED_OUT"),
        run("action-required", "COMPLETED", "ACTION_REQUIRED"),
        run("startup-failure", "COMPLETED", "STARTUP_FAILURE"),
        run("stale", "COMPLETED", "STALE"),
        run("queued", "QUEUED", null, null),
        run("in-progress", "IN_PROGRESS", null),
        status("status-success", "SUCCESS"),
        status("status-pending", "PENDING"),
        status("status-expected", "EXPECTED"),
        status("status-failure", "FAILURE"),
        status("status-error", "ERROR"),
      ]),
    ]);
    const found = await github.requiredChecks("7", HEAD);
    assert.deepEqual(
      Object.fromEntries(found.map((check) => [check.name, check.conclusion])),
      {
        "action-required": "failure",
        cancelled: "failure",
        failure: "failure",
        "in-progress": "pending",
        neutral: "success",
        queued: "pending",
        skipped: "success",
        stale: "failure",
        "startup-failure": "failure",
        "status-error": "failure",
        "status-expected": "pending",
        "status-failure": "failure",
        "status-pending": "pending",
        "status-success": "success",
        success: "success",
        "timed-out": "failure",
      },
    );
    // Without a details address a check run links its summary on GitHub; a status may link nothing.
    assert.equal(
      found.find((check) => check.name === "success")?.link,
      "https://github.com/acme/widgets/runs/success",
    );
    assert.equal(
      found.find((check) => check.name === "status-success")?.link,
      null,
    );
    player.assertDone();
  });

  it("takes the run started last as the latest, whatever order GitHub lists the runs in", async () => {
    for (const nodes of [
      [
        run("check", "COMPLETED", "SUCCESS", "2026-12-01T10:30:00Z"),
        run("check", "COMPLETED", "FAILURE", "2026-12-01T10:00:00Z"),
      ],
      [
        run("check", "COMPLETED", "FAILURE", "2026-12-01T10:00:00Z"),
        run("check", "COMPLETED", "SUCCESS", "2026-12-01T10:30:00Z"),
      ],
    ]) {
      const { github } = host([read7(), checks(nodes)]);
      assert.deepEqual(
        (await github.requiredChecks("7", HEAD)).map(
          (check) => check.conclusion,
        ),
        ["success"],
      );
    }
  });

  it("ranks a run that ended without a start before every started run, in either order", async () => {
    const cancelled = run("check", "COMPLETED", "CANCELLED", null);
    const started = run(
      "check",
      "COMPLETED",
      "SUCCESS",
      "2026-12-01T10:00:00Z",
    );
    for (const nodes of [
      [cancelled, started],
      [started, cancelled],
    ]) {
      const { github } = host([read7(), checks(nodes)]);
      assert.deepEqual(
        (await github.requiredChecks("7", HEAD)).map(
          (check) => check.conclusion,
        ),
        ["success"],
      );
    }
  });

  it("links a check run's summary when its details address is empty", async () => {
    const { github } = host([
      read7(),
      checks([{ ...run("check", "COMPLETED", "SUCCESS"), detailsUrl: "" }]),
    ]);
    assert.deepEqual(await github.requiredChecks("7", HEAD), [
      {
        name: "check",
        conclusion: "success",
        link: "https://github.com/acme/widgets/runs/check",
      },
    ]);
  });

  it("fails on an answer that lacks part of what the query asks", async () => {
    const malformed: Array<[string, unknown]> = [
      ["a null node", null],
      [
        "a check run without its status",
        { ...run("check", "COMPLETED", "SUCCESS"), status: undefined },
      ],
      [
        "a check run whose start is not a time",
        run("check", "COMPLETED", "SUCCESS", "soon"),
      ],
      [
        "a check run without its start",
        { ...run("check", "COMPLETED", "SUCCESS"), startedAt: undefined },
      ],
      [
        "a status without its state",
        { ...status("status", "SUCCESS"), state: undefined },
      ],
      [
        "a status whose time is not a time",
        { ...status("status", "SUCCESS"), createdAt: "soon" },
      ],
    ];
    for (const [what, node] of malformed) {
      const { github } = host([read7(), checks([node])]);
      await assert.rejects(
        github.requiredChecks("7", HEAD),
        isHostError("failed", /without its name, result or time/),
        what,
      );
    }
    for (const object of [
      { __typename: "Commit" },
      { __typename: "Commit", statusCheckRollup: {} },
    ]) {
      const { github } = host([
        read7(),
        {
          ...checks([]),
          response: {
            status: 200,
            body: { data: { repository: { object } } },
          },
        },
      ]);
      await assert.rejects(
        github.requiredChecks("7", HEAD),
        isHostError("failed", /holds no list/),
        JSON.stringify(object),
      );
    }
  });

  it("takes a run again that has not started yet as the latest", async () => {
    const { github } = host([
      read7(),
      checks([
        run("check", "COMPLETED", "SUCCESS"),
        run("check", "QUEUED", null, null),
      ]),
    ]);
    assert.deepEqual(
      (await github.requiredChecks("7", HEAD)).map((check) => check.conclusion),
      ["pending"],
    );
  });

  it("fails with not-found for a commit GitHub does not know", async () => {
    const { github } = host([
      read7(),
      {
        ...checks([]),
        response: {
          status: 200,
          body: { data: { repository: { object: null } } },
        },
      },
    ]);
    await assert.rejects(
      github.requiredChecks("7", HEAD),
      isHostError("not-found", /No commit/),
    );
  });

  it("fails on a check without a result it can read", async () => {
    const { github } = host([
      read7(),
      checks([{ __typename: "CheckRun", name: "check", status: "COMPLETED" }]),
    ]);
    await assert.rejects(
      github.requiredChecks("7", HEAD),
      isHostError("failed", /without its name, result or time/),
    );
  });
});

describe("GitHub pull requests: the log of a required check (#67)", () => {
  const JOBS =
    "/repos/acme/widgets/actions/runs/5001/jobs?filter=latest&per_page=100&page=1";
  const LOGS = "/repos/acme/widgets/actions/jobs/6001/logs";
  const rollup = (node: Record<string, unknown>): RecordedExchange => ({
    request: {
      method: "POST",
      path: "/graphql",
      body: {
        query: REQUIRED_CHECKS_QUERY,
        variables: {
          owner: "acme",
          repo: "widgets",
          commit: HEAD,
          number: 7,
          after: null,
        },
      },
    },
    response: {
      status: 200,
      body: {
        data: {
          repository: {
            object: {
              __typename: "Commit",
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [node],
                },
              },
            },
          },
        },
      },
    },
  });
  const failed = (more: Record<string, unknown> = {}) =>
    rollup({
      __typename: "CheckRun",
      name: "check",
      status: "COMPLETED",
      conclusion: "FAILURE",
      detailsUrl: null,
      permalink: "https://github.com/acme/widgets/runs/7001",
      startedAt: "2026-12-01T10:00:00Z",
      databaseId: 7001,
      checkSuite: { workflowRun: { databaseId: 5001 } },
      isRequired: true,
      ...more,
    });
  const jobs = (checkRun: number): RecordedExchange => ({
    request: { method: "GET", path: JOBS },
    response: {
      status: 200,
      body: {
        total_count: 1,
        jobs: [
          {
            id: 6001,
            check_run_url: `https://api.github.com/repos/acme/widgets/check-runs/${checkRun}`,
          },
        ],
      },
    },
  });
  const logs = (status: number, location?: string): RecordedExchange => ({
    request: { method: "GET", path: LOGS },
    response: {
      status,
      ...(location === undefined ? {} : { headers: { location } }),
    },
  });

  it("gives none for a check run of no workflow run, and asks nothing more", async () => {
    const { github, player } = host([
      read7(),
      failed({ checkSuite: { workflowRun: null } }),
    ]);
    assert.equal(await github.checkLog("7", HEAD, "check", 100), null);
    player.assertDone();
  });

  it("gives none for a log that is gone", async () => {
    for (const status of [404, 410]) {
      const { github, player } = host([
        read7(),
        failed(),
        jobs(7001),
        logs(status),
      ]);
      assert.equal(await github.checkLog("7", HEAD, "check", 100), null);
      player.assertDone();
    }
  });

  it("fails when no job of the run is the check run's", async () => {
    const { github } = host([read7(), failed(), jobs(7002)]);
    await assert.rejects(
      github.checkLog("7", HEAD, "check", 100),
      isHostError(
        "failed",
        /workflow run 5001 lists no job whose check run is 7001/,
      ),
    );
  });

  it("follows no link to the log that is not plain https, and sends it nothing", async () => {
    for (const location of [
      "http://results.example/log.txt",
      "https://user:secret@results.example/log.txt",
    ]) {
      const { github, player } = host([
        read7(),
        failed(),
        jobs(7001),
        logs(302, location),
      ]);
      await assert.rejects(
        github.checkLog("7", HEAD, "check", 100),
        isHostError("failed", /is not a plain https address/),
      );
      player.assertDone();
    }
  });
  it("fails on a list of jobs that is not one, or on the check run's job without its identifier", async () => {
    for (const [body, said] of [
      [{ total_count: 0 }, /holds no list of jobs/],
      [
        {
          total_count: 1,
          jobs: [
            {
              check_run_url:
                "https://api.github.com/repos/acme/widgets/check-runs/7001",
            },
          ],
        },
        /listed the job of check run 7001 without its identifier/,
      ],
    ] as const) {
      const { github, player } = host([
        read7(),
        failed(),
        {
          request: { method: "GET", path: JOBS },
          response: { status: 200, body },
        },
      ]);
      await assert.rejects(
        github.checkLog("7", HEAD, "check", 100),
        isHostError("failed", said),
      );
      player.assertDone();
    }
  });

  it("fails on a link to the log that is not a URL, and sends it nothing", async () => {
    const { github, player } = host([
      read7(),
      failed(),
      jobs(7001),
      logs(302, "::not a link"),
    ]);
    await assert.rejects(
      github.checkLog("7", HEAD, "check", 100),
      isHostError("failed", /link to the log of job 6001 is not a URL/),
    );
    player.assertDone();
  });

  it("fails when the download of the log answers other than 200, or does not answer", async () => {
    const link =
      "https://results.actions.example/logs/job-6001.txt?sig=short-lived";
    for (const status of [302, 403, 500]) {
      const { github, player } = host([
        read7(),
        failed(),
        jobs(7001),
        logs(302, link),
        {
          request: { method: "GET", path: link },
          response: { status, text: "no log here" },
        },
      ]);
      await assert.rejects(
        github.checkLog("7", HEAD, "check", 100),
        isHostError(
          "failed",
          new RegExp(
            `results\\.actions\\.example answered ${status} to the download of the log of job 6001`,
          ),
        ),
      );
      player.assertDone();
    }
    const player = new RecordedFetch(
      [read7(), failed(), jobs(7001), logs(302, link)],
      {
        apiUrl: "https://api.github.com",
        token: TOKEN,
      },
    );
    const github = new GitHubHost({
      owner: "acme",
      repo: "widgets",
      env: { GITHUB_TOKEN: TOKEN },
      fetch: (url, init) =>
        url === link
          ? Promise.reject(new Error("the connection was reset"))
          : player.fetch(url, init),
    });
    await assert.rejects(
      github.checkLog("7", HEAD, "check", 100),
      isHostError(
        "failed",
        /the download of the log of job 6001 from results\.actions\.example failed: the connection was reset/,
      ),
    );
    player.assertDone();
  });
});

describe("GitHub required check names", () => {
  const REF = "refs/heads/winch/6-run-one-step";
  const NAME = "winch/6-run-one-step";
  const RULES = (page: number) =>
    `/repos/acme/widgets/rules/branches/winch%2F6-run-one-step?per_page=100&page=${page}`;
  const GRAPHQL = {
    method: "POST",
    path: "/graphql",
    body: {
      query: REQUIRED_NAMES_QUERY,
      variables: { owner: "acme", repo: "widgets", ref: REF },
    },
  };

  function protection(
    contexts: unknown,
    ref: unknown = { refUpdateRule: { requiredStatusCheckContexts: contexts } },
  ): RecordedExchange {
    return {
      request: GRAPHQL,
      response: { status: 200, body: { data: { repository: { ref } } } },
    };
  }

  function rules(page: number, body: unknown): RecordedExchange {
    return {
      request: { method: "GET", path: RULES(page) },
      response: { status: 200, body },
    };
  }

  function rule(...contexts: string[]) {
    return {
      type: "required_status_checks",
      parameters: {
        required_status_checks: contexts.map((context) => ({ context })),
      },
    };
  }

  const refused = { status: 403, body: { message: "Resource not accessible" } };

  it("gives the names of both kinds of rule, one in both, once, sorted", async () => {
    const { github, player } = host([
      protection(["lint", "check"]),
      rules(1, [{ type: "deletion" }, rule("e2e", "check")]),
    ]);
    assert.deepEqual(await github.requiredCheckNames(NAME), [
      "check",
      "e2e",
      "lint",
    ]);
    player.assertDone();
  });

  it("reads a second page of rules when the first is full", async () => {
    const full = Array.from({ length: 99 }, () => ({ type: "deletion" }));
    const { github, player } = host([
      protection(null),
      rules(1, [...full, rule("one")]),
      rules(2, [rule("two")]),
    ]);
    assert.deepEqual(await github.requiredCheckNames(NAME), ["one", "two"]);
    player.assertDone();
  });

  it("gives no name for requiredStatusCheckContexts null, an empty list or no rule", async () => {
    for (const first of [
      protection(null),
      protection([]),
      protection(undefined, { refUpdateRule: null }),
    ]) {
      const { github, player } = host([first, rules(1, [])]);
      assert.deepEqual(await github.requiredCheckNames(NAME), []);
      player.assertDone();
    }
  });

  it("fails not-found for a null ref", async () => {
    const { github } = host([protection(undefined, null)]);
    await assert.rejects(
      github.requiredCheckNames(NAME),
      isHostError("not-found", /No branch winch\/6-run-one-step/),
    );
  });

  it("fails, never with an empty list, when either read fails", async () => {
    for (const exchanges of [
      [{ request: GRAPHQL, response: refused }],
      [
        protection(["check"]),
        {
          request: { method: "GET", path: RULES(1) },
          response: refused,
        },
      ],
    ]) {
      const { github, player } = host(exchanges);
      await assert.rejects(
        github.requiredCheckNames(NAME),
        isHostError("failed"),
      );
      player.assertDone();
    }
  });

  it("fails when the contexts are neither a list nor null, or the rules are not a list", async () => {
    for (const exchanges of [
      [protection("check")],
      [protection({ 0: "check" })],
      [protection([1])],
      [protection(null), rules(1, { type: "required_status_checks" })],
      [protection(null), rules(1, [{ type: "required_status_checks" }])],
    ]) {
      const { github, player } = host(exchanges);
      await assert.rejects(
        github.requiredCheckNames(NAME),
        isHostError("failed"),
      );
      player.assertDone();
    }
  });

  describe("the shapes of an answer (#176)", () => {
    const RULESET = [
      { type: "pull_request", parameters: {} },
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [
            { context: "e2e" },
            { context: "check", integration_id: 15368 },
          ],
        },
      },
    ];

    async function names(exchanges: RecordedExchange[]) {
      const { github, player } = host(exchanges);
      const found = await github.requiredCheckNames(NAME);
      player.assertDone();
      return found;
    }

    async function fails(exchanges: RecordedExchange[], message: RegExp) {
      const { github, player } = host(exchanges);
      await assert.rejects(
        github.requiredCheckNames(NAME),
        isHostError("failed", message),
      );
      player.assertDone();
    }

    it("gives the names of a branch protection rule", async () => {
      assert.deepEqual(
        await names([protection(["lint", "check"]), rules(1, [])]),
        ["check", "lint"],
      );
    });

    it("gives no name for refUpdateRule null", async () => {
      assert.deepEqual(
        await names([
          protection(undefined, { refUpdateRule: null }),
          rules(1, []),
        ]),
        [],
      );
    });

    it("gives no name for requiredStatusCheckContexts null", async () => {
      assert.deepEqual(await names([protection(null), rules(1, [])]), []);
    });

    it("gives the names of a ruleset beside a rule of another type", async () => {
      assert.deepEqual(await names([protection(null), rules(1, RULESET)]), [
        "check",
        "e2e",
      ]);
    });

    it("gives no name for an empty list of rules", async () => {
      assert.deepEqual(await names([protection(null), rules(1, [])]), []);
    });

    it("fails for a ref without refUpdateRule", async () => {
      await fails(
        [protection(undefined, {})],
        /holds neither the rule of the branch nor null$/,
      );
    });

    it("fails for a refUpdateRule that is neither an object nor null", async () => {
      await fails(
        [protection(undefined, { refUpdateRule: "x" })],
        /holds neither the rule of the branch nor null$/,
      );
    });

    it("fails for a refUpdateRule without requiredStatusCheckContexts", async () => {
      await fails(
        [protection(undefined, { refUpdateRule: {} })],
        /holds neither the rule of the branch nor null$/,
      );
    });

    it("fails for a rule that is null", async () => {
      await fails(
        [protection(null), rules(1, [null, ...RULESET])],
        /holds a rule without its type$/,
      );
    });

    it("fails for a rule without a type of text", async () => {
      await fails(
        [
          protection(null),
          rules(1, [
            {
              kind: "required_status_checks",
              parameters: { required_status_checks: [{ context: "guards" }] },
            },
          ]),
        ],
        /holds a rule without its type$/,
      );
    });
  });
});
