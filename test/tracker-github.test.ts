import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { type SignalMap, TrackerError } from "../src/tracker/contract.ts";
import { type FetchLike, GitHubTracker } from "../src/tracker/github.ts";
import {
  type RecordedExchange,
  RecordedFetch,
} from "./helpers/recorded-fetch.ts";

const SIGNALS: SignalMap = {
  ready: { label: "winch:ready" },
  run: { label: "winch:run" },
  "needs-human": { label: "winch:needs-human" },
};
const TOKEN = "test-token-not-real";
const recordings = JSON.parse(
  readFileSync(
    new URL("fixtures/github/adapter.json", import.meta.url),
    "utf8",
  ),
) as Record<string, RecordedExchange[]>;

function recorded(name: string, before: RecordedExchange[] = []) {
  const exchanges = recordings[name];
  assert.ok(exchanges !== undefined, `no recording ${name}`);
  const player = new RecordedFetch([...before, ...exchanges], {
    apiUrl: "https://api.github.com",
    token: TOKEN,
  });
  const tracker = new GitHubTracker({
    owner: "acme",
    repo: "widgets",
    signals: SIGNALS,
    env: { GITHUB_TOKEN: TOKEN },
    fetch: player.fetch,
  });
  return { tracker, player };
}

const noNetwork: FetchLike = () => {
  throw new Error("this test makes no request");
};

function isTrackerError(kind: TrackerError["kind"], pattern?: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof TrackerError);
    assert.equal(error.kind, kind);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  };
}

describe("GitHub adapter: setup", () => {
  it("refuses to start without a token in the environment", () => {
    assert.throws(
      () =>
        new GitHubTracker({
          owner: "acme",
          repo: "widgets",
          signals: SIGNALS,
          env: { GITHUB_TOKEN: "" },
          fetch: noNetwork,
        }),
      isTrackerError("invalid", /GITHUB_TOKEN or GH_TOKEN/),
    );
  });

  it("takes the token from GH_TOKEN when GITHUB_TOKEN is not set", async () => {
    // The player checks the token on every request and fails on one it does not expect.
    const player = new RecordedFetch(recordings["deleted-account"] ?? [], {
      apiUrl: "https://api.github.com",
      token: "other-test-token",
    });
    const tracker = new GitHubTracker({
      owner: "acme",
      repo: "widgets",
      signals: SIGNALS,
      env: { GH_TOKEN: "other-test-token" },
      fetch: player.fetch,
    });
    await tracker.signalOrigin("5", "run");
    player.assertDone();
  });

  it("rejects a signal mapped to a status, which GitHub Issues does not have", () => {
    assert.throws(
      () =>
        new GitHubTracker({
          owner: "acme",
          repo: "widgets",
          signals: { ...SIGNALS, run: { status: "In Progress" } },
          env: { GITHUB_TOKEN: TOKEN },
          fetch: noNetwork,
        }),
      isTrackerError("invalid", /signal run/),
    );
  });
});

describe("GitHub adapter: answers", () => {
  it("names nobody for a signal set by a deleted account", async () => {
    const { tracker, player } = recorded("deleted-account");
    const origin = await tracker.signalOrigin("5", "run");
    assert.deepEqual(origin, { actor: null, at: "2026-12-01T10:00:00Z" });
    player.assertDone();
  });

  it("reads every page of events before it answers", async () => {
    const filler = {
      event: "renamed",
      actor: { login: "bob" },
      created_at: "2026-11-30T09:00:00Z",
    };
    const firstPage: RecordedExchange = {
      request: {
        method: "GET",
        path: "/repos/acme/widgets/issues/5/events?per_page=100&page=1",
      },
      response: {
        status: 200,
        body: Array.from({ length: 100 }, () => filler),
      },
    };
    const { tracker, player } = recorded("events-page-two", [
      ...(recordings["open-item"] ?? []),
      firstPage,
    ]);
    const origin = await tracker.signalOrigin("5", "run");
    assert.equal(origin?.actor, "alice");
    player.assertDone();
  });

  it("reports a login as GitHub gives it, an app's [bot] suffix and letter case included (#7)", async () => {
    const events = (login: string): RecordedExchange => ({
      request: {
        method: "GET",
        path: "/repos/acme/widgets/issues/5/events?per_page=100&page=1",
      },
      response: {
        status: 200,
        body: [
          {
            event: "labeled",
            actor: { login },
            created_at: "2026-12-01T10:00:00Z",
            label: { name: "winch:run" },
          },
        ],
      },
    });
    for (const login of ["Winch-Author-Lab[bot]", "Alice"]) {
      const exchanges = [...(recordings["open-item"] ?? []), events(login)];
      const player = new RecordedFetch(exchanges, {
        apiUrl: "https://api.github.com",
        token: TOKEN,
      });
      const tracker = new GitHubTracker({
        owner: "acme",
        repo: "widgets",
        signals: SIGNALS,
        env: { GITHUB_TOKEN: TOKEN },
        fetch: player.fetch,
      });
      const origin = await tracker.signalOrigin("5", "run");
      assert.deepEqual(origin, { actor: login, at: "2026-12-01T10:00:00Z" });
      player.assertDone();
    }
  });

  it("names no setter of a label the issue carries when its last event for that label is a removal (review of #24, round 2)", async () => {
    const event = (kind: string, at: string) => ({
      event: kind,
      actor: { login: "alice" },
      created_at: at,
      label: { name: "winch:run" },
    });
    const exchanges: RecordedExchange[] = [
      ...(recordings["open-item"] ?? []),
      {
        request: {
          method: "GET",
          path: "/repos/acme/widgets/issues/5/events?per_page=100&page=1",
        },
        response: {
          status: 200,
          body: [
            event("labeled", "2026-12-01T10:00:00Z"),
            event("unlabeled", "2026-12-01T10:05:00Z"),
          ],
        },
      },
    ];
    const player = new RecordedFetch(exchanges, {
      apiUrl: "https://api.github.com",
      token: TOKEN,
    });
    const tracker = new GitHubTracker({
      owner: "acme",
      repo: "widgets",
      signals: SIGNALS,
      env: { GITHUB_TOKEN: TOKEN },
      fetch: player.fetch,
    });
    assert.equal(await tracker.signalOrigin("5", "run"), null);
    player.assertDone();
  });

  it("treats a pull request number as no item", async () => {
    const { tracker, player } = recorded("pull-request-number");
    await assert.rejects(tracker.read("12"), isTrackerError("not-found"));
    player.assertDone();
  });

  // Every operation that names an item, as a call with the item reference it is given.
  const operations: Array<
    [string, (tracker: GitHubTracker, ref: string) => Promise<unknown>]
  > = [
    ["read", (t, ref) => t.read(ref)],
    ["signalOrigin", (t, ref) => t.signalOrigin(ref, "run")],
    ["setSignal", (t, ref) => t.setSignal(ref, "run")],
    ["clearSignal", (t, ref) => t.clearSignal(ref, "run")],
    [
      "postEvent",
      (t, ref) =>
        t.postEvent(ref, {
          kind: "plan",
          title: "p",
          fields: [],
          sections: [],
        }),
    ],
    [
      "writeStateComment, new",
      (t, ref) =>
        t.writeStateComment(
          ref,
          { title: "s", fields: [], sections: [] },
          null,
        ),
    ],
    [
      "writeStateComment, overwrite",
      (t, ref) =>
        t.writeStateComment(
          ref,
          { title: "s", fields: [], sections: [] },
          "3101",
        ),
    ],
    [
      "linkPullRequest",
      (t, ref) =>
        t.linkPullRequest(ref, {
          url: "https://github.com/acme/widgets/pull/12",
        }),
    ],
    ["closeIfOpen", (t, ref) => t.closeIfOpen(ref)],
  ];

  // Review of #13, finding 3, and review of #16, finding 6: the labels, comments and pull
  // request endpoints accept a pull request number too, so every operation reads the item
  // first and sends nothing after a read that names no item.
  const noItem: Array<[string, string, string, RegExp]> = [
    ["a pull request number", "pull-request-number", "12", /pull request/],
    ["a missing item", "missing-item", "404", /404/],
  ];
  for (const [what, recording, ref, message] of noItem) {
    for (const [name, call] of operations) {
      it(`${name} refuses ${what} and sends nothing after the read`, async () => {
        const { tracker, player } = recorded(recording);
        await assert.rejects(
          call(tracker, ref),
          isTrackerError("not-found", message),
        );
        player.assertDone();
        assert.deepEqual(
          player.sent.map((sent) => `${sent.method} ${sent.path}`),
          [`GET /repos/acme/widgets/issues/${ref}`],
        );
      });
    }
  }

  // Review of #16, finding 1: GitHub answers for a transferred item from its new place, and
  // a write to the number in that answer would land on another item.
  const moved: Array<[string, string, RegExp]> = [
    [
      "another number",
      "moved-number",
      /No item 5 in acme\/widgets: GitHub answered with item 99 at \S+\/acme\/widgets\/issues\/99, so the item moved or the repository was renamed/,
    ],
    [
      "another number than its URL names",
      "moved-number-only",
      /No item 5 in acme\/widgets: GitHub answered with item 99 at \S+\/acme\/widgets\/issues\/5,/,
    ],
    [
      "another repository",
      "moved-repository",
      /No item 5 in acme\/widgets: GitHub answered with item 5 at \S+\/acme\/gadgets\/issues\/5, so the item moved or the repository was renamed/,
    ],
    [
      "a redirect",
      "moved-permanently",
      /GitHub answered 301 to GET \/repos\/acme\/widgets\/issues\/5: it moved to https:\/\/api\.github\.com\/repositories\/42\/issues\/5, as after a transfer or a repository rename, and winch follows no redirect/,
    ],
  ];
  for (const [what, recording, message] of moved) {
    for (const [name, call] of operations) {
      it(`${name} fails as not-found on an answer with ${what}, and sends nothing after the read`, async () => {
        const { tracker, player } = recorded(recording);
        await assert.rejects(
          call(tracker, "5"),
          isTrackerError("not-found", message),
        );
        player.assertDone();
        assert.deepEqual(
          player.sent.map((sent) => `${sent.method} ${sent.path}`),
          ["GET /repos/acme/widgets/issues/5"],
        );
      });
    }
  }

  it("does not overwrite a comment when GitHub answers the comment read with another comment", async () => {
    const { tracker, player } = recorded("overwrite-other-comment");
    await assert.rejects(
      tracker.writeStateComment(
        "5",
        { title: "s", fields: [], sections: [] },
        "3101",
      ),
      isTrackerError("not-found"),
    );
    player.assertDone();
  });

  it("treats a reference that is not a number as no item, without a request", async () => {
    const { tracker, player } = recorded("deleted-account");
    await assert.rejects(tracker.read("PROJ-1"), isTrackerError("not-found"));
    assert.equal(player.sent.length, 0);
  });

  // Review of #16, small points: the URL in an answer must be on the API the adapter talks to.
  function itemAnswer(url: string): RecordedExchange[] {
    return [
      {
        request: { method: "GET", path: "/repos/acme/widgets/issues/5" },
        response: {
          status: 200,
          body: {
            number: 5,
            url,
            title: "t",
            body: "",
            state: "open",
            labels: [],
          },
        },
      },
    ];
  }

  for (const url of [
    "https://evil.example/repos/acme/widgets/issues/5",
    "http://api.github.com/repos/acme/widgets/issues/5",
    "https://api.github.com:8443/repos/acme/widgets/issues/5",
    "https://api.github.com/prefix/repos/acme/widgets/issues/5",
    "https://api.github.com/repos/acme/widgets/issues/5?x=1",
    "https://user@api.github.com/repos/acme/widgets/issues/5",
  ]) {
    it(`refuses an item answer whose url is not on the API it asked: ${url}`, async () => {
      const player = new RecordedFetch(itemAnswer(url), {
        apiUrl: "https://api.github.com",
        token: TOKEN,
      });
      const tracker = new GitHubTracker({
        owner: "acme",
        repo: "widgets",
        signals: SIGNALS,
        env: { GITHUB_TOKEN: TOKEN },
        fetch: player.fetch,
      });
      await assert.rejects(tracker.read("5"), isTrackerError("not-found"));
      player.assertDone();
    });
  }

  it("takes an answer whose url ends in one slash, and one on an API with a path", async () => {
    for (const [apiUrl, url] of [
      [
        "https://api.github.com",
        "https://api.github.com/repos/acme/widgets/issues/5/",
      ],
      [
        "https://ghe.example/api/v3",
        "https://ghe.example/api/v3/repos/ACME/Widgets/issues/5",
      ],
    ] as const) {
      const player = new RecordedFetch(itemAnswer(url), {
        apiUrl,
        token: TOKEN,
      });
      const tracker = new GitHubTracker({
        owner: "acme",
        repo: "widgets",
        signals: SIGNALS,
        env: { GITHUB_TOKEN: TOKEN },
        fetch: player.fetch,
        apiUrl,
      });
      assert.equal((await tracker.read("5")).ref, "5");
      player.assertDone();
    }
  });

  it("says that the object moved and names no place when a 3xx answer has no Location", async () => {
    const player = new RecordedFetch(
      [
        {
          request: { method: "GET", path: "/repos/acme/widgets/issues/5" },
          response: { status: 307 },
        },
      ],
      { apiUrl: "https://api.github.com", token: TOKEN },
    );
    const tracker = new GitHubTracker({
      owner: "acme",
      repo: "widgets",
      signals: SIGNALS,
      env: { GITHUB_TOKEN: TOKEN },
      fetch: player.fetch,
    });
    await assert.rejects(
      tracker.read("5"),
      isTrackerError(
        "not-found",
        /^GitHub answered 307 to GET \/repos\/acme\/widgets\/issues\/5: it moved, as after a transfer or a repository rename, and winch follows no redirect$/,
      ),
    );
  });

  it("reports an error answer as failed, with GitHub's message and without the token", async () => {
    const { tracker, player } = recorded("rate-limited");
    await assert.rejects(tracker.read("5"), (error: unknown) => {
      assert.ok(error instanceof TrackerError);
      assert.equal(error.kind, "failed");
      assert.match(error.message, /403.*API rate limit exceeded/);
      assert.doesNotMatch(error.message, new RegExp(TOKEN));
      return true;
    });
    player.assertDone();
  });

  it("reports a request that never reached GitHub as failed", async () => {
    const tracker = new GitHubTracker({
      owner: "acme",
      repo: "widgets",
      signals: SIGNALS,
      env: { GITHUB_TOKEN: TOKEN },
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await assert.rejects(
      tracker.read("5"),
      isTrackerError("failed", /did not reach GitHub/),
    );
  });
});

describe("GitHub adapter: the identifier of a new comment (review of #18, finding 4)", () => {
  const issue: RecordedExchange = {
    request: { method: "GET", path: "/repos/acme/widgets/issues/5" },
    response: {
      status: 200,
      body: {
        number: 5,
        url: "https://api.github.com/repos/acme/widgets/issues/5",
        title: "t",
        body: "",
        state: "open",
        labels: [],
      },
    },
  };
  const content = { title: "State", fields: [], sections: [] };
  for (const [what, answer] of [
    [
      "no id",
      { issue_url: "https://api.github.com/repos/acme/widgets/issues/5" },
    ],
    [
      "an id that is not a number",
      {
        id: "3101",
        issue_url: "https://api.github.com/repos/acme/widgets/issues/5",
      },
    ],
    [
      "another item in its issue_url",
      {
        id: 3101,
        issue_url: "https://api.github.com/repos/acme/widgets/issues/7",
      },
    ],
    ["no issue_url", { id: 3101 }],
  ] as const) {
    for (const [operation, write] of [
      [
        "postEvent",
        (tracker: GitHubTracker) =>
          tracker.postEvent("5", { kind: "pull-request-opened", ...content }),
      ],
      [
        "writeStateComment",
        (tracker: GitHubTracker) =>
          tracker.writeStateComment("5", content, null),
      ],
    ] as const) {
      it(`${operation} refuses an answer with ${what} instead of storing it`, async () => {
        const player = new RecordedFetch(
          [
            issue,
            {
              request: {
                method: "POST",
                path: "/repos/acme/widgets/issues/5/comments",
                check: () => {},
              },
              response: { status: 201, body: answer },
            },
          ],
          { apiUrl: "https://api.github.com", token: TOKEN },
        );
        const tracker = new GitHubTracker({
          owner: "acme",
          repo: "widgets",
          signals: SIGNALS,
          env: { GITHUB_TOKEN: TOKEN },
          fetch: player.fetch,
        });
        await assert.rejects(
          write(tracker),
          isTrackerError("failed", /names no comment on item 5/),
        );
        player.assertDone();
      });
    }
  }
});

describe("GitHub adapter: linking a pull request", () => {
  it("names the item with its repository when the pull request lives elsewhere", async () => {
    const { tracker, player } = recorded("link-other-repository");
    await tracker.linkPullRequest("5", {
      url: "https://github.com/acme/docs/pull/7",
    });
    player.assertDone();
  });

  it("leaves a pull request alone that already closes the item", async () => {
    const { tracker, player } = recorded("link-already-closing");
    await tracker.linkPullRequest("5", {
      url: "https://github.com/acme/widgets/pull/12",
    });
    player.assertDone();
  });

  it("does not take a reference to another number for this item", async () => {
    const { tracker, player } = recorded("link-other-number");
    await tracker.linkPullRequest("5", {
      url: "https://github.com/acme/widgets/pull/12",
    });
    player.assertDone();
  });

  it("fails as invalid, and edits nothing, when the pull request does not target the default branch", async () => {
    const { tracker, player } = recorded("link-other-base");
    await assert.rejects(
      tracker.linkPullRequest("5", {
        url: "https://github.com/acme/widgets/pull/12",
      }),
      isTrackerError(
        "invalid",
        /targets release-1\.x, not the default branch main, so its merge would not close item 5/,
      ),
    );
    player.assertDone();
  });

  it("does not edit a pull request when GitHub answers its read with another one", async () => {
    const { tracker, player } = recorded("link-other-pull");
    await assert.rejects(
      tracker.linkPullRequest("5", {
        url: "https://github.com/acme/widgets/pull/12",
      }),
      isTrackerError("not-found", /another pull request .*pulls\/13/),
    );
    player.assertDone();
  });

  it("rejects a pull request that is not on GitHub, without a request", async () => {
    const { tracker, player } = recorded("link-already-closing");
    await assert.rejects(
      tracker.linkPullRequest("5", {
        url: "https://gitlab.example.com/acme/widgets/-/merge_requests/3",
      }),
      isTrackerError("invalid"),
    );
    assert.equal(player.sent.length, 0);
  });
});

describe("GitHub adapter: where the token goes (review of #14, finding 8)", () => {
  function trackerAt(apiUrl: string, sent: string[]) {
    return new GitHubTracker({
      owner: "acme",
      repo: "widgets",
      signals: SIGNALS,
      env: { GITHUB_TOKEN: TOKEN },
      apiUrl,
      fetch: async (url) => {
        sent.push(url);
        return new Response(
          JSON.stringify({
            number: 1,
            url: `${apiUrl.replace(/\/$/, "")}/repos/acme/widgets/issues/1`,
            title: "t",
            body: "",
            state: "open",
            labels: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
  }

  for (const apiUrl of [
    "http://api.github.com",
    "http://127.0.0.1.example.com",
    "ftp://api.github.com",
    "https://user:secret@ghe.example.com/api/v3",
    "api.github.com",
  ]) {
    it(`refuses ${apiUrl}`, () => {
      assert.throws(
        () => trackerAt(apiUrl, []),
        (error: unknown) =>
          error instanceof TrackerError &&
          error.kind === "invalid" &&
          !error.message.includes("secret"),
      );
    });
  }

  for (const apiUrl of [
    "https://ghe.example.com/api/v3/",
    "http://127.0.0.1:8080",
    "http://localhost:3000",
    "http://[::1]:3000",
  ]) {
    it(`sends the token to ${apiUrl}`, async () => {
      const sent: string[] = [];
      await trackerAt(apiUrl, sent).read("1");
      assert.deepEqual(sent, [
        `${apiUrl.replace(/\/$/, "")}/repos/acme/widgets/issues/1`,
      ]);
    });
  }
});

// #64: the three reads on the GitHub adapter. The trial issue's answers are GitHub's own; the
// cases around them use the shapes those answers have.
const trial = JSON.parse(
  readFileSync(
    new URL("fixtures/github/trial-34.json", import.meta.url),
    "utf8",
  ),
) as {
  query: string;
  before: TrialState;
  after: TrialState;
  missing: { status: number; graphql: unknown };
  comments: { path: string; answer: unknown[] };
};

interface TrialState {
  issue: { created_at: string; updated_at: string };
  events: unknown[];
  graphql: unknown;
}

const TRIAL_ITEM = "/repos/lucaskasprzyk/sdlc-ci-lab/issues/34";

function trialExchange(
  state: TrialState,
  read: "issue" | "events" | "comments" | "graphql",
): RecordedExchange {
  if (read === "graphql") {
    return {
      request: {
        method: "POST",
        path: "/graphql",
        body: {
          query: trial.query,
          variables: {
            owner: "lucaskasprzyk",
            name: "sdlc-ci-lab",
            number: 34,
          },
        },
      },
      response: { status: 200, body: state.graphql },
    };
  }
  if (read === "comments") {
    return {
      request: { method: "GET", path: trial.comments.path },
      response: { status: 200, body: trial.comments.answer },
    };
  }
  const path =
    read === "issue" ? TRIAL_ITEM : `${TRIAL_ITEM}/events?per_page=100&page=1`;
  return {
    request: { method: "GET", path },
    response: { status: 200, body: state[read] },
  };
}

function trialTracker(exchanges: RecordedExchange[]) {
  const player = new RecordedFetch(exchanges, {
    apiUrl: "https://api.github.com",
    token: TOKEN,
  });
  const tracker = new GitHubTracker({
    owner: "lucaskasprzyk",
    repo: "sdlc-ci-lab",
    // The trial's label stands for `ready`, so its event is the setting of a signal.
    signals: { ...SIGNALS, ready: { label: "question" } },
    env: { GITHUB_TOKEN: TOKEN },
    fetch: player.fetch,
  });
  return { tracker, player };
}

describe("GitHub adapter: the reads of a recorded trial item", () => {
  const { before, after } = trial;

  it("gives no last edit for an item whose label and comment came after creation, and the edit's time after a body edit", async () => {
    const { tracker, player } = trialTracker([
      trialExchange(before, "issue"),
      trialExchange(before, "issue"),
      trialExchange(before, "graphql"),
      trialExchange(after, "issue"),
      trialExchange(after, "issue"),
      trialExchange(after, "graphql"),
    ]);
    // GitHub moved updated_at for the label and the comment; the adapter does not read it.
    assert.notEqual(before.issue.updated_at, before.issue.created_at);
    const unedited = await tracker.read("34");
    assert.equal(await tracker.descriptionEditedAt("34"), null);
    const edited = await tracker.read("34");
    assert.notEqual(edited.descriptionRevision, unedited.descriptionRevision);
    assert.equal(
      await tracker.descriptionEditedAt("34"),
      "2026-12-10T13:15:25Z",
    );
    player.assertDone();
  });

  it("reads when the signal was set and the comment, marked by the list", async () => {
    const { tracker, player } = trialTracker([
      trialExchange(before, "issue"),
      trialExchange(before, "events"),
      trialExchange(after, "issue"),
      trialExchange(after, "comments"),
      trialExchange(after, "issue"),
      trialExchange(after, "comments"),
    ]);
    assert.equal(
      await tracker.signalSetAt("34", "ready"),
      "2026-12-10T13:14:11Z",
    );
    const comments = [
      {
        id: "7587207412",
        actor: "lucaskasprzyk",
        at: "2026-12-10T13:14:16Z",
        text: "Trial comment after the label.",
      },
      {
        id: "7587248732",
        actor: "lucaskasprzyk",
        at: "2026-12-10T13:15:50Z",
        text: "Trial done: recorded before and after one body edit as tracker fixtures for winch #64.",
      },
    ];
    assert.deepEqual(
      await tracker.commentsSince("34", before.issue.created_at, [
        "LucasKasprzyk",
      ]),
      comments.map((comment) => ({ ...comment, listed: true })),
    );
    assert.deepEqual(
      await tracker.commentsSince("34", before.issue.created_at, ["alice"]),
      comments.map((comment) => ({ ...comment, listed: false })),
    );
    player.assertDone();
  });

  it("fails when GitHub's GraphQL answer names no item", async () => {
    // GitHub's answer for a number that names no item, here standing for an item deleted
    // between the two reads.
    const { tracker, player } = trialTracker([
      trialExchange(before, "issue"),
      {
        ...trialExchange(before, "graphql"),
        response: { status: trial.missing.status, body: trial.missing.graphql },
      },
    ]);
    await assert.rejects(
      tracker.descriptionEditedAt("34"),
      isTrackerError("failed", /Could not resolve to an Issue/),
    );
    player.assertDone();
  });
});

function replayed(exchanges: RecordedExchange[]) {
  const player = new RecordedFetch(exchanges, {
    apiUrl: "https://api.github.com",
    token: TOKEN,
  });
  const tracker = new GitHubTracker({
    owner: "acme",
    repo: "widgets",
    signals: SIGNALS,
    env: { GITHUB_TOKEN: TOKEN },
    fetch: player.fetch,
  });
  return { tracker, player };
}

describe("GitHub adapter: the reads of #64", () => {
  const item = recordings["open-item"] ?? [];
  const graphql = (body: unknown): RecordedExchange => ({
    request: {
      method: "POST",
      path: "/graphql",
      body: {
        query: trial.query,
        variables: { owner: "acme", name: "widgets", number: 5 },
      },
    },
    response: { status: 200, body },
  });
  const page = (
    number: number,
    body: unknown[],
    asked = "2026-12-01T23:59:59Z",
  ): RecordedExchange => ({
    request: {
      method: "GET",
      path: `/repos/acme/widgets/issues/5/comments?since=${encodeURIComponent(asked)}&per_page=100&page=${number}`,
    },
    response: { status: 200, body },
  });
  const comment = (
    id: number,
    created: string,
    updated = created,
    user: { login: string } | null = { login: "alice" },
    issueUrl = "https://api.github.com/repos/acme/widgets/issues/5",
  ) => ({
    id,
    issue_url: issueUrl,
    user,
    created_at: created,
    updated_at: updated,
    body: `comment ${id}`,
  });

  const answers: Array<[string, unknown, TrackerError["kind"], RegExp]> = [
    [
      "an error that is not NOT_FOUND",
      {
        data: null,
        errors: [
          {
            type: "FORBIDDEN",
            message: "Resource not accessible by integration",
          },
        ],
      },
      "failed",
      /Resource not accessible by integration/,
    ],
    [
      "another repository, as after a rename",
      {
        data: {
          repository: {
            nameWithOwner: "acme/gadgets",
            issue: { number: 5, lastEditedAt: null },
          },
        },
      },
      "not-found",
      /another item \(acme\/gadgets#5\)/,
    ],
    [
      "another number",
      {
        data: {
          repository: {
            nameWithOwner: "acme/widgets",
            issue: { number: 6, lastEditedAt: null },
          },
        },
      },
      "not-found",
      /another item \(acme\/widgets#6\)/,
    ],
    [
      "no time",
      {
        data: {
          repository: {
            nameWithOwner: "ACME/Widgets",
            issue: { number: 5, lastEditedAt: "yesterday" },
          },
        },
      },
      "failed",
      /with no time/,
    ],
  ];
  for (const [what, answer, kind, message] of answers) {
    it(`refuses a GraphQL answer with ${what}`, async () => {
      const { tracker, player } = replayed([...item, graphql(answer)]);
      await assert.rejects(
        tracker.descriptionEditedAt("5"),
        isTrackerError(kind, message),
      );
      player.assertDone();
    });
  }

  it("asks GraphQL only on GitHub.com and sends it nothing elsewhere", async () => {
    const sent: string[] = [];
    const tracker = new GitHubTracker({
      owner: "acme",
      repo: "widgets",
      signals: SIGNALS,
      env: { GITHUB_TOKEN: TOKEN },
      apiUrl: "https://ghe.example.com/api/v3",
      fetch: async (url) => {
        sent.push(url);
        return new Response(
          JSON.stringify({
            number: 5,
            url: "https://ghe.example.com/api/v3/repos/acme/widgets/issues/5",
            title: "t",
            body: "",
            state: "open",
            labels: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await assert.rejects(
      tracker.descriptionEditedAt("5"),
      isTrackerError("invalid", /only on https:\/\/api\.github\.com/),
    );
    // The item's own REST read, and nothing to a GraphQL address guessed from it.
    assert.deepEqual(sent, [
      "https://ghe.example.com/api/v3/repos/acme/widgets/issues/5",
    ]);
  });

  it("reads every page of comments and filters by when a comment was written", async () => {
    // Written before the bound and edited after it, as GitHub's `since` returns them; only the
    // last of the page was written at the bound, as identifiers grow with the time of writing.
    const first = Array.from({ length: 99 }, (_, index) =>
      comment(1000 + index, "2026-12-01T12:00:00Z", "2026-12-02T06:00:00Z"),
    );
    first.push(comment(1099, "2026-12-02T00:00:00Z"));
    const { tracker, player } = replayed([
      ...item,
      page(1, first),
      page(2, [
        comment(2000, "2026-12-03T00:00:00Z", undefined, null),
        comment(2001, "2026-12-03T00:00:01Z", undefined, { login: "ghost" }),
      ]),
    ]);
    const comments = await tracker.commentsSince("5", "2026-12-02T00:00:00Z", [
      "alice",
      "ghost",
    ]);
    assert.deepEqual(
      comments.map(({ id, actor, listed }) => ({ id, actor, listed })),
      [
        { id: "1099", actor: "alice", listed: true },
        { id: "2000", actor: null, listed: false },
        { id: "2001", actor: null, listed: false },
      ],
    );
    player.assertDone();
  });

  it("refuses a comment of another item in the answer", async () => {
    const { tracker, player } = replayed([
      ...item,
      page(
        1,
        [
          comment(
            1,
            "2026-12-02T00:00:00Z",
            undefined,
            { login: "alice" },
            "https://api.github.com/repos/acme/widgets/issues/6",
          ),
        ],
        "2026-11-30T23:59:59Z",
      ),
    ]);
    await assert.rejects(
      tracker.commentsSince("5", "2026-12-01T00:00:00Z", []),
      isTrackerError("failed", /not one of item 5/),
    );
    player.assertDone();
  });

  // Each comment is valid but for one field, and the bound is before every time in them, the
  // year 2026 too, so without the check of that field the comment would be returned.
  const notOfItem = /not one of item 5$/;
  const noTime =
    /holds comment 3101 of item 5, whose created_at is missing or not a time$/;
  const unreadable: Array<[string, Record<string, unknown>, RegExp]> = [
    ["no id", { id: undefined }, notOfItem],
    ["an id that is a string", { id: "3101" }, notOfItem],
    ["the id 0", { id: 0 }, notOfItem],
    ["no created_at", { created_at: undefined }, noTime],
    ["a created_at that is no time", { created_at: "yesterday" }, noTime],
    ["a created_at that is a number", { created_at: 2026 }, noTime],
  ];
  for (const [what, field, message] of unreadable) {
    it(`refuses a comment with ${what}`, async () => {
      const { tracker, player } = replayed([
        ...item,
        page(
          1,
          [{ ...comment(3101, "2026-12-02T00:00:00Z"), ...field }],
          "2025-11-30T23:59:59Z",
        ),
      ]);
      await assert.rejects(
        tracker.commentsSince("5", "2025-12-01T00:00:00Z", []),
        isTrackerError("failed", message),
      );
      player.assertDone();
    });
  }

  it("refuses a since that is not a time and sends nothing", async () => {
    await assert.rejects(
      new GitHubTracker({
        owner: "acme",
        repo: "widgets",
        signals: SIGNALS,
        env: { GITHUB_TOKEN: TOKEN },
        fetch: noNetwork,
      }).commentsSince("5", "since the stop", []),
      isTrackerError("invalid", /Not a time/),
    );
  });

  const reads: Array<
    [string, (tracker: GitHubTracker, ref: string) => Promise<unknown>]
  > = [
    ["signalSetAt", (t, ref) => t.signalSetAt(ref, "ready")],
    [
      "commentsSince",
      (t, ref) => t.commentsSince(ref, "2026-12-01T00:00:00Z", []),
    ],
    ["descriptionEditedAt", (t, ref) => t.descriptionEditedAt(ref)],
  ];
  const noItem: Array<[string, string, string, RegExp]> = [
    ["a pull request number", "pull-request-number", "12", /pull request/],
    ["a missing item", "missing-item", "404", /404/],
  ];
  for (const [what, recording, ref, message] of noItem) {
    for (const [name, call] of reads) {
      it(`${name} refuses ${what} and sends nothing after the read`, async () => {
        const { tracker, player } = recorded(recording);
        await assert.rejects(
          call(tracker, ref),
          isTrackerError("not-found", message),
        );
        player.assertDone();
        assert.deepEqual(
          player.sent.map((sent) => `${sent.method} ${sent.path}`),
          [`GET /repos/acme/widgets/issues/${ref}`],
        );
      });
    }
  }
});

describe("GitHub adapter: opening an item (#70)", () => {
  const PATH = "/repos/acme/widgets/issues";
  const KEY = "5d0c1f7e-3b1a-4c55-9a57-0f6f5f1f7a01";
  const ITEM = { title: "Red", description: `Why: ${KEY}`, bug: true };
  const ONCE = { key: KEY, since: "2026-12-14T09:00:00.900Z", by: "bot[bot]" };
  const LIST = `${PATH}?state=all&sort=created&direction=asc&since=2026-12-14T08%3A59%3A59Z&per_page=100&page=`;
  const listed = (number: number, change: Record<string, unknown> = {}) => ({
    number,
    url: `https://api.github.com${PATH}/${number}`,
    title: "Red",
    body: `Why: ${KEY}`,
    state: "open",
    labels: [],
    user: { login: "bot[bot]" },
    created_at: "2026-12-14T09:00:00Z",
    ...change,
  });

  function answering(pages: unknown[], posted?: unknown) {
    const player = new RecordedFetch(
      [
        ...pages.map((body, i) => ({
          request: { method: "GET", path: `${LIST}${i + 1}` },
          response: { status: 200, body },
        })),
        ...(posted === undefined
          ? []
          : [
              {
                request: {
                  method: "POST",
                  path: PATH,
                  body: {
                    title: ITEM.title,
                    body: ITEM.description,
                    labels: ["bug"],
                  },
                },
                response: { status: 201, body: posted },
              },
            ]),
      ],
      { apiUrl: "https://api.github.com", token: TOKEN },
    );
    const tracker = new GitHubTracker({
      owner: "acme",
      repo: "widgets",
      signals: SIGNALS,
      env: { GITHUB_TOKEN: TOKEN },
      fetch: player.fetch,
    });
    return { tracker, player };
  }

  it("finds the item on a later page, in the second of the time, whatever the case of the login", async () => {
    const full = Array.from({ length: 100 }, (_, i) =>
      listed(i + 1, { body: null }),
    );
    const { tracker, player } = answering([
      full,
      [listed(101, { user: { login: "BOT[bot]" } }), listed(102)],
    ]);
    assert.equal(await tracker.openItem(ITEM, ONCE), "101");
    player.assertDone();
  });

  it("opens one when what is listed is a pull request, earlier, another's or nobody's", async () => {
    const { tracker, player } = answering(
      [
        [
          listed(1, { pull_request: { url: "x" } }),
          listed(2, { created_at: "2026-12-14T08:59:59Z" }),
          listed(3, { user: { login: "mallory" } }),
          listed(4, { user: { login: "ghost" } }),
          listed(5, { user: null }),
          listed(6, { body: "No key" }),
        ],
      ],
      listed(7),
    );
    assert.equal(await tracker.openItem(ITEM, ONCE), "7");
    player.assertDone();
  });

  it("fails, and opens nothing, when the list names an item it cannot place", async () => {
    for (const change of [
      { url: "https://api.github.com/repos/acme/other/issues/1" },
      { number: 2 },
      { created_at: "noon" },
    ]) {
      const { tracker, player } = answering([[listed(1, change)]]);
      await assert.rejects(
        tracker.openItem(ITEM, ONCE),
        isTrackerError("failed", /holds an item without its number/),
      );
      player.assertDone();
    }
  });

  it("fails when the answer to the opening names no item of the repository", async () => {
    for (const posted of [
      listed(7, { url: "https://api.github.com/repos/acme/other/issues/7" }),
      listed(7, { number: undefined }),
      null,
    ]) {
      const { tracker } = answering([], posted);
      await assert.rejects(
        tracker.openItem(ITEM),
        isTrackerError("failed", /though one may have been opened/),
      );
    }
  });
});
