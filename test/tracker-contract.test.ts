import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { renderMarkdown } from "../src/content/markdown.ts";
import type { SignalMap } from "../src/tracker/contract.ts";
import { GitHubTracker } from "../src/tracker/github.ts";
import {
  type CommentBody,
  MemoryTracker,
  type MemoryTrackerOptions,
  renderDocument,
  textBody,
} from "./helpers/memory-tracker.ts";
import {
  type RecordedExchange,
  RecordedFetch,
} from "./helpers/recorded-fetch.ts";
import {
  CONTRACT_TESTS,
  type ContractHarness,
  type ContractTest,
  trackerContract,
} from "./helpers/tracker-contract.ts";

const OPEN_TITLE = "Add the tracker contract";
const OPEN_DESCRIPTION =
  "## What\n\nThe adapter interface for trackers.\n\n## Done when\n\n- The contract suite passes.";

const JIRA_LIKE: MemoryTrackerOptions = {
  signals: {
    ready: { status: "Selected for Development" },
    run: { status: "In Progress" },
    "needs-human": { status: "Waiting for Input" },
  },
  refPrefix: "PROJ",
  bodyFormat: "document",
  actor: "winch-automation",
  openStatus: "To Do",
  closedStatus: "Done",
};

// Labels stay on an item when it closes, as on GitHub.
const LABEL_MODE: MemoryTrackerOptions = {
  signals: {
    ready: { label: "winch:ready" },
    run: { label: "winch:run" },
    "needs-human": { label: "winch:needs-human" },
  },
  refPrefix: null,
  bodyFormat: "markdown",
  actor: "winch-bot",
  openStatus: "open",
  closedStatus: "closed",
};

const LINEAR_LIKE: MemoryTrackerOptions = {
  signals: {
    ready: { status: "Todo" },
    run: { status: "In Progress" },
    "needs-human": { status: "Blocked" },
  },
  refPrefix: "ENG",
  bodyFormat: "markdown",
  // An integration that acts through an application token is recorded without a person.
  actor: null,
  openStatus: "Backlog",
  closedStatus: "Done",
};

function bodyText(body: CommentBody): string {
  return typeof body === "string" ? body : JSON.stringify(body);
}

async function memoryHarness(
  options: MemoryTrackerOptions,
): Promise<ContractHarness> {
  const tracker = new MemoryTracker(options);
  const closedItem = tracker.addItem({
    title: "Add the metrics journal",
    description: "The journal.",
  });
  tracker.setSignalBy(closedItem, "run", "alice", "2026-11-29T09:00:00Z");
  await tracker.closeIfOpen(closedItem);
  const ref = tracker.addItem({
    title: OPEN_TITLE,
    description: OPEN_DESCRIPTION,
  });
  tracker.setSignalBy(ref, "ready", "alice", "2026-11-30T09:00:00Z");
  const otherItem = tracker.addItem({
    title: "Document the tracker",
    description: "Docs.",
  });
  const prefix = options.refPrefix === null ? "" : `${options.refPrefix}-`;
  return {
    tracker,
    openItem: { ref, title: OPEN_TITLE, description: OPEN_DESCRIPTION },
    closedItem,
    otherItem,
    missingItem: `${prefix}404`,
    missingCommentId: "comment-404",
    pullRequest: { url: "https://git.example.com/acme/widgets/pull/12" },
    editDescription: async (item, description, at) =>
      tracker.editDescription(item, description, at),
    setSignalBy: async (item, signal, actor, at) =>
      tracker.setSignalBy(item, signal, actor, at),
    dropSignalOutsideHistory: async (item, signal) =>
      tracker.dropSignalOutsideHistory(item, signal),
    addComment: async (item, copyOf) => {
      tracker.addComment(
        item,
        options.bodyFormat === "document" ? JSON.parse(copyOf) : copyOf,
      );
    },
    addCommentBy: async (item, actor, at, text) => {
      tracker.addComment(item, textBody(options.bodyFormat, text), actor, at);
    },
    comments: async (item) =>
      tracker
        .comments(item)
        .map((comment) => ({ id: comment.id, body: bodyText(comment.body) })),
    // The reference renderers, never the stand-in under test: what the stand-in adds to a
    // body in its own rendering must show up as a difference.
    render: (content) =>
      bodyText(
        options.bodyFormat === "markdown"
          ? renderMarkdown(content)
          : renderDocument(content),
      ),
    linkedPullRequests: async (item) =>
      tracker.links(item).map((link) => link.url),
    self: options.actor,
    addItemBy: async (actor, at, description) => {
      tracker.addItem({ title: "Another item", description, actor, at });
    },
    isBug: async (item) => tracker.isBug(item),
    finish: () => {},
  };
}

const GITHUB_SIGNALS: SignalMap = {
  ready: { label: "winch:ready" },
  run: { label: "winch:run" },
  "needs-human": { label: "winch:needs-human" },
};
const API_URL = "https://api.github.com";
const TEST_TOKEN = "test-token-not-real";
const recordings = JSON.parse(
  readFileSync(
    new URL("fixtures/github/contract.json", import.meta.url),
    "utf8",
  ),
) as Record<string, RecordedExchange[]>;

function gitHubHarness(test: ContractTest): ContractHarness {
  const exchanges = recordings[test];
  assert.ok(exchanges !== undefined, `no recording for ${test}`);
  const player = new RecordedFetch(exchanges, {
    apiUrl: API_URL,
    token: TEST_TOKEN,
  });
  const tracker = new GitHubTracker({
    owner: "acme",
    repo: "widgets",
    signals: GITHUB_SIGNALS,
    env: { GITHUB_TOKEN: TEST_TOKEN },
    fetch: player.fetch,
  });

  // GitHub's state is read back from the requests the adapter made, not from more recordings,
  // so the checks below judge what the adapter actually sent.
  const comments: Array<{ item: string; id: string; body: string }> = [];
  let seen = 0;
  let copies = 0;
  function replay(): void {
    for (const sent of player.sent.slice(seen)) {
      const body = (sent.body as { body?: string } | undefined)?.body ?? "";
      const id = (sent.responseBody as { id?: number } | undefined)?.id;
      if (sent.status >= 300 || id === undefined) continue;
      const posted = /\/issues\/(\d+)\/comments$/.exec(sent.path);
      if (sent.method === "POST" && posted?.[1] !== undefined) {
        comments.push({ item: posted[1], id: String(id), body });
      }
      if (sent.method === "PATCH" && sent.path.includes("/issues/comments/")) {
        const comment = comments.find((c) => c.id === String(id));
        assert.ok(comment !== undefined, `PATCH of unknown comment ${id}`);
        comment.body = body;
      }
    }
    seen = player.sent.length;
  }

  return {
    tracker,
    openItem: { ref: "5", title: OPEN_TITLE, description: OPEN_DESCRIPTION },
    closedItem: "3",
    otherItem: "7",
    missingItem: "404",
    missingCommentId: "99999999",
    pullRequest: { url: "https://github.com/acme/widgets/pull/12" },
    editDescription: async () => {},
    setSignalBy: async () => {},
    dropSignalOutsideHistory: async () => {},
    addComment: async (item, copyOf) => {
      replay();
      copies += 1;
      comments.push({ item, id: `person-${copies}`, body: copyOf });
    },
    // The recording already holds these comments in GitHub's answers.
    addCommentBy: async () => {},
    comments: async (item) => {
      replay();
      return comments
        .filter((comment) => comment.item === item)
        .map(({ id, body }) => ({ id, body }));
    },
    render: renderMarkdown,
    linkedPullRequests: async () => {
      const bodies = new Map<string, string>();
      for (const sent of player.sent) {
        const match = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(
          sent.path,
        );
        if (match === null || sent.status >= 300) continue;
        const source = sent.method === "GET" ? sent.responseBody : sent.body;
        bodies.set(
          `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`,
          (source as { body: string }).body,
        );
      }
      const patches = player.sent.filter(
        (sent) => sent.method === "PATCH" && sent.path.includes("/pulls/"),
      );
      assert.ok(patches.length <= 1, "the pull request was edited twice");
      return [...bodies]
        .filter(([, body]) => /(^|\s)closes #5\b/i.test(body))
        .map(([url]) => url);
    },
    self: "winch-bot[bot]",
    // As for comments, the recording holds these items in GitHub's answers.
    addItemBy: async () => {},
    isBug: async (item) => {
      const opened = player.sent.find(
        (sent) =>
          sent.method === "POST" &&
          sent.path === "/repos/acme/widgets/issues" &&
          String((sent.responseBody as { number?: number }).number) === item,
      );
      const body = opened?.body as { labels?: string[] } | undefined;
      return body?.labels?.includes("bug") ?? false;
    },
    finish: () => player.assertDone(),
  };
}

trackerContract("stand-in, Jira-like", () => memoryHarness(JIRA_LIKE));
trackerContract("stand-in, label mode", () => memoryHarness(LABEL_MODE));
trackerContract("stand-in, Linear-like", () => memoryHarness(LINEAR_LIKE));
trackerContract("GitHub, recorded responses", gitHubHarness);

describe("GitHub recordings", () => {
  it("hold one recording for each contract test and no other", () => {
    assert.deepEqual(
      Object.keys(recordings).sort(),
      [...CONTRACT_TESTS].sort(),
    );
  });
});

// The core must not take GitHub's shape: the tracker's own words may appear only in the
// type that maps a signal to what the tracker offers, which the contract declares.
const CORE_FACING: Record<string, number> = {
  "src/tracker/contract.ts": 1,
  "src/content/model.ts": 0,
  "src/start-permission.ts": 0,
};
const MAPPING_TYPE = /^export type SignalMapping =[^;]*;$/m;

function trackerWordsOutsideMapping(
  source: string,
  mappingTypes = 1,
): string[] {
  const mappings = source.match(new RegExp(MAPPING_TYPE.source, "gm")) ?? [];
  assert.equal(
    mappings.length,
    mappingTypes,
    `the mapping type must be declared ${mappingTypes} times`,
  );
  const rest = source.replace(MAPPING_TYPE, "");
  return rest
    .split("\n")
    .flatMap((line, index) =>
      [...line.matchAll(/label|issue/gi)].map(
        (match) => `${index + 1}: ${match[0]} in ${line.trim()}`,
      ),
    );
}

describe("core-facing tracker types", () => {
  for (const [file, mappingTypes] of Object.entries(CORE_FACING)) {
    it(`${file} says neither label nor issue outside the mapping type`, () => {
      const source = readFileSync(
        new URL(`../${file}`, import.meta.url),
        "utf8",
      );
      assert.deepEqual(trackerWordsOutsideMapping(source, mappingTypes), []);
    });
  }

  it("catches the words anywhere else, in any case", () => {
    const mapping =
      "export type SignalMapping = { label: string } | { status: string };";
    assert.deepEqual(trackerWordsOutsideMapping(mapping), []);
    assert.equal(
      trackerWordsOutsideMapping(
        `${mapping}\n/** The Issue number. */\nexport type Labels = string[];`,
      ).length,
      2,
    );
  });
});
