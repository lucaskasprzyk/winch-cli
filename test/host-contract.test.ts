import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { renderMarkdown } from "../src/content/markdown.ts";
import {
  AUTO_MERGE_MUTATION,
  BODY_LIMIT,
  BYPASS_QUERY,
  GitHubHost,
  REQUIRED_CHECKS_QUERY,
  REQUIRED_NAMES_QUERY,
} from "../src/host/github.ts";
import {
  bodyOfBytes,
  COMMENT,
  HOST_CONTRACT_TESTS,
  type HostContractTest,
  type HostHarness,
  hostContract,
  REVIEW_BODY,
} from "./helpers/host-contract.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RecordedExchange,
  RecordedFetch,
} from "./helpers/recorded-fetch.ts";

// The commits of test/fixtures/github/host-contract.json, which the stand-in is given too.
const HEAD = "3f2a9c1e7b5d4086a1c2e3f405162738495a6b7c";
const PUSHED = "8e4b1d7a2c6f3095b8d0e1f2a3b4c5d6e7f80912";
const MERGED_HEAD = "5c7e9a1b3d5f7092a4c6e8f0b2d4f6a8c0e2a4c6";
const MERGE_COMMIT = "9d1f3b5a7c9e1032b5d7f9a1c3e5a7c9e1b3d5f7";
const CLOSED_HEAD = "2b4d6f8a0c2e4096b8d0f2a4c6e8a0c2e4b6d8f0";
const FORK_HEAD = "7a9c1e3b5d7f9014a6c8e0b2d4f6a8c0e2b4d6f8";
const IDENTITY = "winch-reviewer[bot]";
const OTHER = "octocat";
const WRITE_TIME = "2026-12-01T10:03:00Z";

function memoryHarness(): HostHarness {
  const host = new MemoryHost(IDENTITY);
  host.clock = () => WRITE_TIME;
  host.commentLimit = BODY_LIMIT;
  const branch = "winch/6-run-one-step";
  const open = host.addPull({ branch, head: HEAD });
  const merged = host.addPull({ branch: "winch/5-merged", head: MERGED_HEAD });
  host.merge(merged, MERGE_COMMIT);
  const closed = host.addPull({ branch: "winch/4-closed", head: CLOSED_HEAD });
  host.close(closed);
  const fork = host.addPull({
    branch: "patch-1",
    head: FORK_HEAD,
    fromFork: true,
  });
  return {
    host,
    identity: IDENTITY,
    otherIdentity: OTHER,
    open: { id: open, head: HEAD, base: "main" },
    merged: {
      id: merged,
      head: MERGED_HEAD,
      base: "main",
      mergeCommit: MERGE_COMMIT,
    },
    closed: { id: closed, head: CLOSED_HEAD, base: "main" },
    fork: { id: fork, head: FORK_HEAD, base: "main" },
    missing: "404",
    pushed: PUSHED,
    push: async () => host.push(open, PUSHED),
    reviewByOther: async (verdict, commit) => {
      host.pulls
        .find((pull) => pull.id === open)
        ?.reviews.push({
          verdict,
          commit,
          author: OTHER,
          at: WRITE_TIME,
          body: renderMarkdown(REVIEW_BODY),
          dismissed: false,
        });
    },
    addComment: async (author, at, text) =>
      host.addComment(open, author, at, text),
    // GitHub's logins have no case, so a person may name the account in another one.
    dismiss: async () => host.dismissLatestReview(open, IDENTITY.toUpperCase()),
    reportChecks: async (commit, checks) => {
      for (const check of checks) host.reportCheck({ ...check, commit });
    },
    requireNames: async (names) => {
      host.requiredNames = names;
    },
    writeTime: WRITE_TIME,
    commentLimit: host.commentLimit,
    render: renderMarkdown,
    published: async () =>
      host.pulls
        .flatMap((pull) => pull.reviews)
        .filter((review) => review.author === IDENTITY).length,
    autoMerge: async (id) =>
      host.pulls.find((pull) => pull.id === id)?.autoMerge ?? null,
    setBypass: async (may) => {
      host.bypass = may;
    },
    refuseMerge: async (said) => {
      host.mergeRefusal = said;
    },
    finish: () => {},
  };
}

const API_URL = "https://api.github.com";
const TOKEN = "test-token-not-real";

/**
 * The recordings hold names where the source has the text: a rendered body, a query. Each is
 * put back from the same source the host uses, so the recording pins every other part of a call.
 */
const PLACEHOLDERS: Record<string, string> = {
  $REVIEW_BODY: renderMarkdown(REVIEW_BODY),
  $COMMENT: renderMarkdown(COMMENT),
  $REVIEW_AT_LIMIT: renderMarkdown(bodyOfBytes(BODY_LIMIT, renderMarkdown)),
  $REVIEW_AT_LIMIT_WIDE: renderMarkdown(
    bodyOfBytes(BODY_LIMIT, renderMarkdown, "€"),
  ),
  $AUTO_MERGE_MUTATION: AUTO_MERGE_MUTATION,
  $BYPASS_QUERY: BYPASS_QUERY,
  $REQUIRED_CHECKS_QUERY: REQUIRED_CHECKS_QUERY,
  $REQUIRED_NAMES_QUERY: REQUIRED_NAMES_QUERY,
};

function resolved(value: unknown): unknown {
  if (typeof value === "string") return PLACEHOLDERS[value] ?? value;
  if (Array.isArray(value)) return value.map(resolved);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, resolved(inner)]),
    );
  }
  return value;
}

const HOST_RECORDINGS = resolved(
  JSON.parse(
    readFileSync(
      new URL("fixtures/github/host-contract.json", import.meta.url),
      "utf8",
    ),
  ),
) as Record<string, RecordedExchange[]>;

/** The node identifier the recording gives pull request `id`. */
function nodeId(id: string): string {
  return `PR_kwDOAcme${id}`;
}

function gitHubHarness(test: HostContractTest): HostHarness {
  const exchanges = HOST_RECORDINGS[test];
  assert.ok(exchanges !== undefined, `no recording for ${test}`);
  const player = new RecordedFetch(exchanges, {
    apiUrl: API_URL,
    token: TOKEN,
  });
  const host = new GitHubHost({
    owner: "acme",
    repo: "widgets",
    env: { GITHUB_TOKEN: TOKEN },
    fetch: player.fetch,
  });
  const ok = (status: number) => status >= 200 && status < 300;
  // The recording numbers the comments it arranges from 3001, in the order they are arranged.
  let lastComment = 3000;
  return {
    host,
    identity: IDENTITY,
    otherIdentity: OTHER,
    open: { id: "7", head: HEAD, base: "main" },
    merged: {
      id: "8",
      head: MERGED_HEAD,
      base: "main",
      mergeCommit: MERGE_COMMIT,
    },
    closed: { id: "9", head: CLOSED_HEAD, base: "main" },
    fork: { id: "10", head: FORK_HEAD, base: "main" },
    missing: "404",
    pushed: PUSHED,
    push: async () => {},
    reviewByOther: async () => {},
    addComment: async () => {
      lastComment += 1;
      return String(lastComment);
    },
    dismiss: async () => {},
    reportChecks: async () => {},
    requireNames: async () => {},
    writeTime: WRITE_TIME,
    commentLimit: BODY_LIMIT,
    render: renderMarkdown,
    // GitHub's state is read back from the requests the host sent, so the checks judge them.
    published: async () =>
      player.sent.filter(
        (sent) =>
          sent.method === "POST" &&
          sent.path.endsWith("/reviews") &&
          ok(sent.status),
      ).length,
    autoMerge: async (id) => {
      const turnedOn = player.sent.filter((sent) => {
        const body = sent.body as
          | { query?: unknown; variables?: { pullRequestId?: unknown } }
          | undefined;
        const answer = sent.responseBody as { errors?: unknown } | undefined;
        return (
          sent.path === "/graphql" &&
          body?.query === AUTO_MERGE_MUTATION &&
          body.variables?.pullRequestId === nodeId(id) &&
          ok(sent.status) &&
          answer?.errors === undefined
        );
      });
      assert.ok(turnedOn.length <= 1, "the automatic merge was asked twice");
      const [sent] = turnedOn;
      if (sent === undefined) return null;
      assert.match(AUTO_MERGE_MUTATION, /mergeMethod: SQUASH/);
      const { variables } = sent.body as {
        variables: { expectedHeadOid: string };
      };
      return { method: "squash", head: variables.expectedHeadOid };
    },
    refuseMerge: async () => {},
    setBypass: async () => {},
    finish: () => player.assertDone(),
  };
}

hostContract("stand-in", memoryHarness);
hostContract("GitHub, recorded responses", gitHubHarness);

describe("the stand-in's comments since a time", () => {
  // GitHub gives no fractional times, so only the stand-in can be asked with one.
  const arranged = () => {
    const host = new MemoryHost(IDENTITY);
    const id = host.addPull({ branch: "winch/6-run-one-step", head: HEAD });
    host.addComment(id, OTHER, "2026-12-01T10:00:59.500Z", "before");
    const kept = host.addComment(id, OTHER, "2026-12-01T10:01:00.250Z", "kept");
    return { host, id, kept };
  };

  for (const since of ["2026-12-01T10:01:00Z", "2026-12-01T10:01:00.900Z"]) {
    it(`keeps only the comment of the second of ${since} or later`, async () => {
      const { host, id, kept } = arranged();
      const found = await host.commentsSince(id, since);
      assert.deepEqual(
        found.map((comment) => comment.id),
        [kept],
      );
    });
  }
});

describe("GitHub host recordings", () => {
  it("hold one recording for each contract test and no other", () => {
    assert.deepEqual(
      Object.keys(HOST_RECORDINGS).sort(),
      [...HOST_CONTRACT_TESTS].sort(),
    );
  });

  it("name only placeholders that exist", () => {
    const text = readFileSync(
      new URL("fixtures/github/host-contract.json", import.meta.url),
      "utf8",
    );
    for (const [name] of text.matchAll(/"\$[A-Z_]+"/g)) {
      assert.ok(JSON.parse(name) in PLACEHOLDERS, name);
    }
  });
});
