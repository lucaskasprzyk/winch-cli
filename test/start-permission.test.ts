import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { renderMarkdown } from "../src/content/markdown.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { sameActor } from "../src/start-permission.ts";
import {
  type EventContent,
  eventComment,
  type SignalMap,
} from "../src/tracker/contract.ts";
import { git, makeRepos, type Repos } from "./helpers/git-repo.ts";
import { gitHubServer } from "./helpers/github-server.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import { standInAgent } from "./helpers/standin-agent.ts";
import {
  ACTOR,
  BRANCH,
  DESCRIPTION,
  envWith,
  FaultyTracker,
  githubOrigin,
  journalOf,
  SIGNAL_AT,
  seedBranch,
  TITLE,
  trackerWith,
  winch,
} from "./helpers/step-run.ts";

const scratch = mkdtempSync(join(tmpdir(), "winch-start-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const CI = { CI: "true", ANTHROPIC_API_KEY: "test-api-key" };
const WHERE = `tracker.allowed in ${SETUP_PATH} on origin/main`;
const HOW =
  "A person listed in tracker.allowed of .winch/setup.yaml on the default branch removes the run signal from the open item and sets it again, or sets it when it is not set: the one who set it last is the one who counts.";

function reposWith(setup: string): Repos {
  const r = makeRepos({ [SETUP_PATH]: setup });
  repos.push(r);
  return r;
}

/** `winch step plan 1` with the stand-in agent, a stand-in tracker and host. */
async function stepWith(
  setup: string,
  tracker: FaultyTracker,
  extra: Record<string, string> = CI,
  r: Repos = reposWith(setup),
) {
  const agent = standInAgent(scratch, { artifact: "write" });
  const host = new MemoryHost();
  const result = await winch(["step", "plan", "1"], {
    cwd: r.work,
    env: envWith(agent.bin, extra),
    tracker: () => tracker,
    host: () => host,
  });
  return { r, agent, host, result };
}

/** A tracker whose item 1 had its run signal set by `actor`. */
function signalledBy(actor: string | null): FaultyTracker {
  const tracker = trackerWith();
  tracker.setSignalBy("1", "run", actor, SIGNAL_AT);
  return tracker;
}

/** What a refused run may leave: the comment, and nothing in git, the journal or the host. */
function assertNothingStarted(run: Awaited<ReturnType<typeof stepWith>>): void {
  const { r, agent, host, result } = run;
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.throws(() => agent.record(), /ENOENT/);
  assert.equal(existsSync(journalOf(r.work)), false);
  assert.equal(git(r.work, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(git(r.work, "branch", "--list", BRANCH), "");
  assert.equal(git(r.origin, "branch", "--list", BRANCH), "");
  assert.equal(
    git(r.work, "status", "--porcelain", "--untracked-files=all"),
    "",
  );
  assert.deepEqual(host.pulls, []);
}

function refusal(
  reason: string,
  origin: { actor: string; at: string } | null,
  commit: string,
  listed: boolean,
): EventContent {
  return {
    kind: "question",
    title: "plan was not started on CI",
    fields: [
      { name: "Reason", value: reason },
      ...(origin === null
        ? []
        : [
            { name: "Signal set by", value: origin.actor },
            { name: "Signal set at", value: origin.at },
          ]),
      {
        name: "Setup",
        value: `${SETUP_PATH} on origin/main at ${commit}`,
      },
    ],
    sections: [
      {
        heading: "To start it",
        lines: listed
          ? [
              HOW,
              `To let ${origin?.actor} start runs on CI, add that name to tracker.allowed there.`,
            ]
          : [HOW],
      },
    ],
  };
}

/** The one comment on item 1, which must be the refusal as the one renderer writes it. */
function assertRefusalComment(
  tracker: FaultyTracker,
  expected: EventContent,
): void {
  const comments = tracker.comments("1");
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.body, renderMarkdown(eventComment(expected)));
}

describe("names of actors (#7)", () => {
  it("compare ASCII letters without case and everything else exactly", () => {
    assert.ok(sameActor("Alice", "alice"));
    assert.ok(sameActor("Winch-Author-Lab[BOT]", "winch-author-lab[bot]"));
    assert.ok(!sameActor("alice[bot]", "alice"));
    assert.ok(!sameActor("alice", "alice[bot]"));
    assert.ok(!sameActor(" alice", "alice"));
    assert.ok(!sameActor("alice ", "alice"));
    // U+212A KELVIN SIGN lowercases to "k"; it must not stand for one.
    assert.ok(!sameActor("Kate", "kate"));
    assert.ok(!sameActor("İvan", "ivan"));
    assert.ok(!sameActor("", "alice"));
  });
});

describe("winch step on CI starts only for an actor tracker.allowed lists (#7)", () => {
  it("starts when the actor is listed, in another letter case", async () => {
    const tracker = signalledBy("alice");
    const { result, agent } = await stepWith(
      allowing(MAIN_SETUP, ["bob", "ALICE"]),
      tracker,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Outcome: completed$/m);
    assert.equal(agent.record().env.ANTHROPIC_API_KEY, "test-api-key");
    assert.equal(tracker.originReads, 1);
  });

  it("refuses an actor the list does not name, with one question comment and no trace", async () => {
    const tracker = signalledBy("mallory");
    const run = await stepWith(allowing(MAIN_SETUP, ["alice"]), tracker);
    assertNothingStarted(run);
    const reason = `mallory set the run signal, and ${WHERE} does not list mallory`;
    assert.equal(
      run.result.stderr,
      `winch step: refused to start plan for item 1 on CI: ${reason}\n`,
    );
    assertRefusalComment(
      tracker,
      refusal(
        reason,
        { actor: "mallory", at: SIGNAL_AT },
        git(run.r.work, "rev-parse", "origin/main"),
        true,
      ),
    );
  });

  it("refuses a name that differs only by the [bot] suffix, either way", async () => {
    for (const [listed, actor] of [
      ["winch-author-lab", "winch-author-lab[bot]"],
      ["winch-author-lab[bot]", "winch-author-lab"],
    ]) {
      const tracker = signalledBy(actor ?? "");
      const run = await stepWith(allowing(MAIN_SETUP, [listed ?? ""]), tracker);
      assertNothingStarted(run);
      assert.match(run.result.stderr, /does not list/);
    }
  });

  it("refuses everyone when tracker.allowed is empty or left out", async () => {
    for (const setup of [
      allowing(MAIN_SETUP, []),
      `${MAIN_SETUP}tracker:\n  allowed:\n`,
      MAIN_SETUP,
    ]) {
      const tracker = signalledBy(ACTOR);
      const run = await stepWith(setup, tracker);
      assertNothingStarted(run);
      const reason = `alice set the run signal, and ${WHERE} is empty, so nobody may start a run on CI`;
      assert.equal(
        run.result.stderr,
        `winch step: refused to start plan for item 1 on CI: ${reason}\n`,
      );
      assertRefusalComment(
        tracker,
        refusal(
          reason,
          { actor: "alice", at: SIGNAL_AT },
          git(run.r.work, "rev-parse", "origin/main"),
          true,
        ),
      );
    }
  });

  it("refuses an item whose run signal is not set now: never set, or removed again", async () => {
    const removed = trackerWith();
    await removed.clearSignal("1", "run");
    // Never set: an item of its own, for which the tracker holds no origin of run at all.
    const fresh = new FaultyTracker(trackerWith().options);
    fresh.addItem({ title: TITLE, description: DESCRIPTION });
    for (const tracker of [removed, fresh]) {
      const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
      assertNothingStarted(run);
      const reason =
        "the run signal is not set on item 1 now: it was never set, or it was removed again";
      assertRefusalComment(
        tracker,
        refusal(
          reason,
          null,
          git(run.r.work, "rev-parse", "origin/main"),
          false,
        ),
      );
    }
  });

  it("refuses an item that does not carry the signal, whatever origin the tracker reports (review of #24, finding 1)", async () => {
    // An adapter whose history still names a listed setter after the signal is gone.
    class HistoryTracker extends FaultyTracker {
      override async signalOrigin() {
        this.originReads += 1;
        return { actor: ACTOR, at: SIGNAL_AT };
      }
    }
    const tracker = new HistoryTracker(trackerWith().options);
    tracker.addItem({ title: TITLE, description: DESCRIPTION });
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
    assertNothingStarted(run);
    assert.match(
      run.result.stderr,
      /: the run signal is not set on item 1 now/,
    );
    assert.equal(tracker.comments("1").length, 1);
  });

  it("refuses an item that carries the signal when the tracker names no setting of it (review of #24, finding 1)", async () => {
    class NoHistoryTracker extends FaultyTracker {
      override async signalOrigin() {
        this.originReads += 1;
        return null;
      }
    }
    const tracker = new NoHistoryTracker(trackerWith().options);
    tracker.addItem({ title: TITLE, description: DESCRIPTION });
    tracker.setSignalBy("1", "run", ACTOR, SIGNAL_AT);
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
    assertNothingStarted(run);
    const reason =
      "item 1 carries the run signal, but the tracker names no setting of it: its history holds none, or the signal was removed meanwhile";
    assert.equal(
      run.result.stderr,
      `winch step: refused to start plan for item 1 on CI: ${reason}\n`,
    );
    assertRefusalComment(
      tracker,
      refusal(reason, null, git(run.r.work, "rev-parse", "origin/main"), false),
    );
  });

  it("refuses a closed item with a comment that says it is closed", async () => {
    const tracker = trackerWith(true);
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
    assertNothingStarted(run);
    const reason = "item 1 is closed, so its run signal starts nothing";
    assert.equal(
      run.result.stderr,
      `winch step: refused to start plan for item 1 on CI: ${reason}\n`,
    );
    assertRefusalComment(
      tracker,
      refusal(reason, null, git(run.r.work, "rev-parse", "origin/main"), false),
    );
  });

  it("refuses a signal the tracker cannot say who set", async () => {
    const tracker = signalledBy(null);
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
    assertNothingStarted(run);
    const reason =
      "the tracker names nobody as the one who set the run signal on item 1 (an account that no longer exists, for example)";
    const expected = refusal(
      reason,
      null,
      git(run.r.work, "rev-parse", "origin/main"),
      false,
    );
    expected.fields.splice(
      1,
      0,
      { name: "Signal set by", value: "nobody the tracker names" },
      { name: "Signal set at", value: SIGNAL_AT },
    );
    assertRefusalComment(tracker, expected);
  });

  it("refuses when the origin cannot be read, and says so", async () => {
    const tracker = signalledBy(ACTOR);
    tracker.fail("origin");
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
    assertNothingStarted(run);
    const reason =
      "winch could not read who set the run signal on item 1: origin failed on purpose";
    assert.equal(
      run.result.stderr,
      `winch step: refused to start plan for item 1 on CI: ${reason}\n`,
    );
    assertRefusalComment(
      tracker,
      refusal(reason, null, git(run.r.work, "rev-parse", "origin/main"), false),
    );
  });

  it("stays refused with exit 1 and the reason on stderr when the comment cannot be written", async () => {
    const tracker = signalledBy("mallory");
    tracker.fail("event");
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
    assertNothingStarted(run);
    assert.equal(
      run.result.stderr,
      [
        `winch step: refused to start plan for item 1 on CI: mallory set the run signal, and ${WHERE} does not list mallory`,
        "winch step: the refusal was not posted on item 1: event failed on purpose",
        "",
      ].join("\n"),
    );
    assert.deepEqual(tracker.comments("1"), []);
  });

  it("names the one who set the signal last, after a removal", async () => {
    const tracker = signalledBy(ACTOR);
    await tracker.clearSignal("1", "run");
    tracker.setSignalBy("1", "run", "mallory", "2026-12-02T10:00:00.000Z");
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
    assertNothingStarted(run);
    assert.match(run.result.stderr, /: mallory set the run signal, /);
  });

  it("acts on a signal the tracker carries as a status the same way", async () => {
    // `ready` stays a label: where it is a status too, setting `run` replaces it, and the take
    // refuses an item that does not carry `ready` (docs/architecture.md, "The take").
    const signals: SignalMap = {
      ready: { label: "winch:ready" },
      run: { status: "In Progress" },
      "needs-human": { status: "Waiting" },
    };
    for (const [actor, code] of [
      ["alice", 0],
      ["mallory", 1],
    ] as const) {
      const tracker = new FaultyTracker({
        signals,
        refPrefix: null,
        bodyFormat: "markdown",
        actor: "winch",
        openStatus: "To Do",
        closedStatus: "Done",
      });
      tracker.addItem({ title: TITLE, description: DESCRIPTION });
      tracker.setSignalBy("1", "ready", ACTOR, SIGNAL_AT);
      tracker.setSignalBy("1", "run", actor, SIGNAL_AT);
      const { result } = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
      assert.equal(result.code, code, result.stderr);
      const refusals = tracker
        .comments("1")
        .filter((comment) => String(comment.body).includes("Question"));
      assert.equal(refusals.length, code);
    }
  });

  it("takes the list from the default branch, not from the item's branch", async () => {
    const r = reposWith(allowing(MAIN_SETUP, [ACTOR]));
    seedBranch(r, {
      [SETUP_PATH]: allowing(MAIN_SETUP, [ACTOR, "mallory"]),
    });
    const tracker = signalledBy("mallory");
    const run = await stepWith(MAIN_SETUP, tracker, CI, r);
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.match(run.result.stderr, /does not list mallory/);
    assert.throws(() => run.agent.record(), /ENOENT/);
  });

  it("writes a comment for every refused run, a second one included", async () => {
    const tracker = signalledBy("mallory");
    const r = reposWith(allowing(MAIN_SETUP, [ACTOR]));
    const first = await stepWith("", tracker, CI, r);
    const second = await stepWith("", tracker, CI, r);
    assertNothingStarted(first);
    assertNothingStarted(second);
    const bodies = tracker.comments("1").map((comment) => comment.body);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
  });

  it("lets no actor name become markup or a mention in the comment", async () => {
    const actor = "@octocat **x** <b>y</b> [z](https://example.invalid)";
    const tracker = signalledBy(actor);
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker);
    assertNothingStarted(run);
    const body = String(tracker.comments("1")[0]?.body);
    assert.ok(!body.includes("@octocat"), body);
    assert.ok(!body.includes("**x**"), body);
    assert.ok(!body.includes("<b>"), body);
    assert.ok(!body.includes("](https://"), body);
  });

  it("refuses on CI before it looks at the profile, so an account problem hides no refusal", async () => {
    const tracker = signalledBy("mallory");
    const run = await stepWith(allowing(MAIN_SETUP, [ACTOR]), tracker, {
      CI: "true",
      ANTHROPIC_API_KEY: "",
    });
    assertNothingStarted(run);
    assert.match(run.result.stderr, /: mallory set the run signal, /);
    assert.doesNotMatch(run.result.stderr, /ANTHROPIC_API_KEY/);
    assert.equal(tracker.comments("1").length, 1);
  });

  it("keeps the local order: a profile problem is told before the tracker is built", async () => {
    const r = reposWith(
      MAIN_SETUP.replace(
        "opus-sub:  { provider: claude,",
        "opus-sub:  { provider: toString,",
      ),
    );
    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await winch(["step", "plan", "1"], {
      cwd: r.work,
      env: envWith(agent.bin),
      tracker: () => {
        throw new Error("the tracker was built");
      },
      host: () => new MemoryHost(),
    });
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      'winch step: profile "opus-sub" uses provider toString, which has no launch adapter\n',
    );
  });

  it("asks nothing locally, where a person at the keyboard starts the run", async () => {
    const tracker = trackerWith();
    await tracker.clearSignal("1", "run");
    const run = await stepWith(MAIN_SETUP, tracker, {});
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stdout, /^Outcome: completed$/m);
    assert.equal(tracker.originReads, 0);
  });
});

describe("winch step on CI with the GitHub adapters (#7)", () => {
  const labeled = (login: string) => ({
    event: "labeled",
    actor: { login },
    created_at: "2026-12-01T10:00:00Z",
    label: { name: "winch:run" },
  });

  async function onGitHub(
    events: unknown[],
    labels: string[] = ["winch:ready", "winch:run"],
    origin: "github" | "elsewhere" = "github",
  ) {
    const github = await gitHubServer({
      title: TITLE,
      body: DESCRIPTION,
      events,
      labels,
    });
    try {
      const r = reposWith(allowing(MAIN_SETUP, ["Alice"]));
      if (origin === "github") githubOrigin(r);
      const agent = standInAgent(scratch, { artifact: "write" });
      const result = await winch(["step", "plan", "1"], {
        cwd: r.work,
        env: {
          ...envWith(agent.bin, CI),
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: "acme/widgets",
          GITHUB_API_URL: github.apiUrl,
        },
      });
      return { r, agent, github, result };
    } finally {
      await github.close();
    }
  }

  it("starts for the login that set the label when the list names it", async () => {
    const { r, result, github } = await onGitHub([labeled("alice")]);
    assert.equal(result.code, 0, result.stderr);
    // The step ran and pushed the item branch; since #44 no step opens a pull request, so the
    // branch on origin, not a pull request, shows that it started.
    assert.notEqual(git(r.origin, "branch", "--list", BRANCH), "");
    assert.deepEqual(github.pulls, []);
  });

  it("refuses another login with one comment and no branch, push or pull request", async () => {
    const { r, agent, github, result } = await onGitHub([
      labeled("alice"),
      { ...labeled("alice"), event: "unlabeled" },
      labeled("mallory"),
    ]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /: mallory set the run signal, /);
    assert.throws(() => agent.record(), /ENOENT/);
    assert.equal(git(r.origin, "branch", "--list", BRANCH), "");
    assert.equal(git(r.work, "branch", "--list", BRANCH), "");
    assert.deepEqual(github.pulls, []);
    assert.equal(github.comments.length, 1);
    assert.equal(
      github.comments[0]?.body,
      renderMarkdown(
        eventComment(
          refusal(
            `mallory set the run signal, and ${WHERE} does not list mallory`,
            { actor: "mallory", at: "2026-12-01T10:00:00Z" },
            git(r.work, "rev-parse", "origin/main"),
            true,
          ),
        ),
      ),
    );
    assert.deepEqual(
      github.requests.filter((request) => !request.startsWith("GET ")),
      ["POST /repos/acme/widgets/issues/1/comments"],
    );
  });

  it("refuses an issue whose events say the label is set when the issue does not carry it (review of #24, finding 1)", async () => {
    const { r, github, result } = await onGitHub([labeled("alice")], []);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(
      result.stderr,
      "winch step: refused to start plan for item 1 on CI: the run signal is not set on item 1 now: it was never set, or it was removed again\n",
    );
    assert.equal(git(r.origin, "branch", "--list", BRANCH), "");
    assert.deepEqual(github.pulls, []);
    assert.equal(github.comments.length, 1);
  });

  it("refuses an issue that carries the label when its events name no setting (review of #24, finding 1)", async () => {
    const { r, github, result } = await onGitHub([]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(
      result.stderr,
      /: item 1 carries the run signal, but the tracker names no setting of it: /,
    );
    assert.equal(git(r.origin, "branch", "--list", BRANCH), "");
    assert.deepEqual(github.pulls, []);
    assert.equal(github.comments.length, 1);
  });

  it("posts the refusal although origin names no GitHub repository for the code host (review of #24, finding 3)", async () => {
    const { r, agent, github, result } = await onGitHub(
      [labeled("mallory")],
      ["winch:run"],
      "elsewhere",
    );
    assert.equal(result.code, 1, result.stderr);
    assert.equal(
      result.stderr,
      `winch step: refused to start plan for item 1 on CI: mallory set the run signal, and ${WHERE} does not list mallory\n`,
    );
    assert.throws(() => agent.record(), /ENOENT/);
    assert.equal(git(r.origin, "branch", "--list", BRANCH), "");
    assert.deepEqual(
      github.requests.filter((request) => !request.startsWith("GET ")),
      ["POST /repos/acme/widgets/issues/1/comments"],
    );
  });

  it("still names the code host when origin is elsewhere and the start is allowed", async () => {
    const { r, agent, github, result } = await onGitHub(
      [labeled("alice")],
      ["winch:run"],
      "elsewhere",
    );
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      "winch step: the remote origin does not name a GitHub repository, so winch cannot open its pull request\n",
    );
    // The check ran first and let the start through: the events were read, nothing was posted.
    assert.ok(
      github.requests.includes(
        "GET /repos/acme/widgets/issues/1/events?per_page=100&page=1",
      ),
      github.requests.join("\n"),
    );
    assert.deepEqual(github.comments, []);
    assert.throws(() => agent.record(), /ENOENT/);
    assert.equal(git(r.work, "branch", "--list", BRANCH), "");
  });

  it("refuses an issue that carries the label when its last event for it is a removal (review of #24, round 2)", async () => {
    const { r, agent, github, result } = await onGitHub([
      labeled("alice"),
      { ...labeled("alice"), event: "unlabeled" },
    ]);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(
      result.stderr,
      "winch step: refused to start plan for item 1 on CI: item 1 carries the run signal, but the tracker names no setting of it: its history holds none, or the signal was removed meanwhile\n",
    );
    assert.throws(() => agent.record(), /ENOENT/);
    assert.equal(git(r.origin, "branch", "--list", BRANCH), "");
    assert.deepEqual(github.pulls, []);
    assert.equal(github.comments.length, 1);
  });
});
