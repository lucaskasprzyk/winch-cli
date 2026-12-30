import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../src/main.ts";
import { readJournal } from "../src/metrics.ts";
import { openPullRequest } from "../src/pull-request.ts";
import {
  type ExecutionRecord,
  parseRecord,
  RECORD_FILE,
  serializeRecord,
} from "../src/record.ts";
import { ACTIONS, type StationAction } from "../src/run.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { openItem } from "../src/step.ts";
import { STEPS } from "../src/steps.ts";
import { closings, WITHOUT_SPACE } from "./helpers/closing.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RecordedExchange,
  RecordedFetch,
} from "./helpers/recorded-fetch.ts";
import {
  type RunAgent,
  runAgent,
  STEPS_BEFORE_REVIEW,
  type Turn,
} from "./helpers/run-agent.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import {
  completePlan,
  type StandInBehaviour,
  standInAgent,
  withNoVision,
} from "./helpers/standin-agent.ts";
import {
  ACTOR,
  BRANCH,
  cloneBranch,
  envWith,
  githubOrigin,
  ITEM_DIR,
  journalLines,
  journalOf,
  onOrigin,
  SIGNAL_AT,
  seedBranch,
  step,
  takenRequirements,
  trackerWith,
  winch,
} from "./helpers/step-run.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "winch-publish-"));

const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const ANSWERS = JSON.parse(
  readFileSync(join(root, "test/fixtures/github/publish.json"), "utf8"),
) as Record<string, unknown>;

function answer(name: string, status = 200) {
  const body = ANSWERS[name];
  assert.ok(body !== undefined, `no answer ${name}`);
  return { status, body };
}

function bodyOf(sent: unknown): string {
  const body = (sent as { body?: unknown }).body;
  assert.equal(typeof body, "string");
  return body as string;
}

const ISSUE = "/repos/acme/tracker/issues/6";
const PULLS = "/repos/acme/widgets/pulls";
const OPEN_PULLS = `${PULLS}?state=open&head=acme%3Awinch%2F6-run-one-step&base=main&per_page=100`;
const PULL = `${PULLS}/7`;
const BRANCH_6 = "winch/6-run-one-step";
const FOLDER_6 = ".winch/items/6-run-one-step";

const readItem: RecordedExchange = {
  request: { method: "GET", path: ISSUE },
  response: answer("issue"),
};

/** Lines of the plan's `## End state` that would close other items if nothing stopped them. */
const CLOSING_LINES = [
  "- Fixes #3, as the test shows — `npm test` → exit 0 → pass",
  "- closes: acme/other#4 — Resolved https://github.com/acme/widgets/issues/5 — fixed GH-6 → pass",
  ...WITHOUT_SPACE.map((form) => `- ${form} → pass`),
];

/** The item of the recorded GitHub answers, #6 "Run one step", in a tracker in memory. */
function trackerOf6() {
  const tracker = trackerWith();
  for (let n = 2; n <= 5; n += 1)
    tracker.addItem({ title: `Item ${n}`, description: "" });
  const ref = tracker.addItem({
    title: "Run one step",
    description: (ANSWERS.issue as { body: string }).body,
  });
  assert.equal(ref, "6");
  tracker.setSignalBy(ref, "ready", ACTOR, SIGNAL_AT);
  // The run goes on with the GitHub adapter, so the take has to write down its revision of the
  // same text: another one reads as a description changed after the take (#163).
  const read = tracker.read.bind(tracker);
  tracker.read = async (of) => {
    const item = await read(of);
    const sha = createHash("sha256").update(item.description).digest("hex");
    return { ...item, descriptionRevision: `sha256:${sha}` };
  };
  return tracker;
}

/**
 * The run with the action `pull-request` on GitHub: the item read, no open pull request, a new
 * one, its link, the event, the metrics comment; then the item read again, before the run ends
 * at review, which this winch does not have yet.
 */
function pullRequestRun(): RecordedExchange[] {
  return [
    readItem,
    {
      request: { method: "GET", path: OPEN_PULLS },
      response: { status: 200, body: [] },
    },
    {
      request: {
        method: "POST",
        path: PULLS,
        check: (body) => {
          const sent = body as Record<string, unknown>;
          assert.equal(sent.title, "Run one step");
          assert.equal(sent.head, BRANCH_6);
          assert.equal(sent.base, "main");
          const text = bodyOf(sent);
          assert.match(text, /^### Run one step\n\n- \*\*Item:\*\* 6$/m);
          assert.match(text, /^#### Phases$/m);
          for (const phase of [1, 2]) {
            assert.match(
              text,
              new RegExp(
                `^\\| ${phase}\\\\: Part ${phase} \\| [0-9a-f]{40} \\| 0 \\| ${FOLDER_6.replaceAll(".", "\\.")}/phases/${phase}\\.md \\|$`,
                "m",
              ),
            );
          }
          assert.match(text, /^- package\.json \(changed\)\\: /m);
          // The agent's keywords stay to be read, and close nothing.
          assert.match(text, /"Fixes" \\#3/);
          assert.deepEqual(closings(text), []);
        },
      },
      response: answer("pull-opened", 201),
    },
    readItem,
    { request: { method: "GET", path: PULL }, response: answer("pull-opened") },
    {
      request: {
        method: "PATCH",
        path: PULL,
        check: (body) => {
          const text = bodyOf(body);
          assert.match(text, /\n\nCloses acme\/tracker#6$/);
          assert.deepEqual(closings(text), ["Closes acme/tracker#6"]);
        },
      },
      response: answer("pull-linked"),
    },
    readItem,
    {
      request: {
        method: "POST",
        path: `${ISSUE}/comments`,
        check: (body) =>
          assert.match(
            bodyOf(body),
            /^### Pull request opened\\: Run one step\n\n- \*\*Pull request:\*\* https\\:\/\/github\.com\/acme\/widgets\/pull\/7$/m,
          ),
      },
      response: answer("event-comment", 201),
    },
    // The record holds the state comment of the tracker in memory, which GitHub does not have:
    // the action writes a new one, which names the pull request.
    readItem,
    {
      request: {
        method: "POST",
        path: `${ISSUE}/comments`,
        check: (body) => {
          const text = bodyOf(body);
          assert.match(text, /^- \*\*Step:\*\* pull-request$/m);
          assert.match(
            text,
            /^- \*\*Pull request:\*\* https\\:\/\/github\.com\/acme\/widgets\/pull\/7$/m,
          );
          assert.match(text, /^- \*\*Attempts:\*\* 4$/m);
        },
      },
      response: answer("state-comment", 201),
    },
    { request: { method: "GET", path: PULL }, response: answer("pull-linked") },
    {
      request: {
        method: "POST",
        path: "/repos/acme/widgets/issues/7/comments",
        check: (body) => {
          const text = bodyOf(body);
          assert.match(text, /^### Metrics for 6$/m);
          // plan, plan-review and the two phases, all before the pull request.
          assert.match(text, /^- \*\*Attempts:\*\* 4$/m);
          assert.equal(text.match(/\| completed \|$/gm)?.length, 4);
          assert.doesNotMatch(text, /Recorded here/);
        },
      },
      response: answer("metrics-comment", 201),
    },
    readItem,
  ];
}

/**
 * A step from another clone after the pull request opened: it reads the identifiers of both
 * comments from the branch's record and overwrites them, and creates nothing.
 */
function stepFromOtherClone(): RecordedExchange[] {
  return [
    readItem,
    readItem,
    {
      request: {
        method: "GET",
        path: "/repos/acme/tracker/issues/comments/3002",
      },
      response: answer("state-comment"),
    },
    {
      request: {
        method: "PATCH",
        path: "/repos/acme/tracker/issues/comments/3002",
        check: (body) => {
          assert.match(bodyOf(body), /^- \*\*Outcome:\*\* completed$/m);
          assert.match(bodyOf(body), /^- \*\*Attempts:\*\* 5$/m);
        },
      },
      response: answer("state-comment"),
    },
    { request: { method: "GET", path: PULL }, response: answer("pull-linked") },
    {
      request: {
        method: "GET",
        path: "/repos/acme/widgets/issues/comments/3003",
      },
      response: answer("metrics-comment"),
    },
    {
      request: {
        method: "PATCH",
        path: "/repos/acme/widgets/issues/comments/3003",
        check: (body) => {
          const text = bodyOf(body);
          assert.match(text, /^- \*\*Attempts:\*\* 5$/m);
          assert.match(
            text,
            /^- \*\*Recorded here:\*\* The table and the time, token and round totals show only the 1 of 5 attempts recorded on this machine\.$/m,
          );
          assert.match(text, /^- \*\*Cost:\*\* <span>\$<\/span>0\.06$/m);
          // One row: the attempt of this machine, which has just ended.
          assert.equal(text.match(/\| completed \|$/gm)?.length, 1);
        },
      },
      response: answer("metrics-comment"),
    },
  ];
}

describe("publishing on recorded GitHub answers (criterion 3 of #6; the pull request moved by #44)", () => {
  it("opens one pull request after the last phase, with the item's link at the end of its body and no other item closed, and a run from a fresh clone opens no other", async () => {
    const r = makeRepos({
      [SETUP_PATH]: RUN_SETUP,
      "package.json": '{ "scripts": { "test": "true" } }\n',
    });
    repos.push(r);
    githubOrigin(r);
    // The steps up to the last phase run with the tracker and host in memory, and stop where this
    // winch would have no action pull-request.
    const tracker = trackerOf6();
    const agent = runAgent(scratch, {
      ...TWO_PHASES,
      plan: [{ phases: 2, endState: CLOSING_LINES.join("\n") }],
      phase: [
        {
          files: {
            "package.json": '{ "scripts": { "test": "node --test" } }\n',
          },
        },
        {},
      ],
    });
    const before = await runOf({ r, tracker, host: new MemoryHost() }, agent, {
      ref: "6",
      actions: { take: ACTIONS.take as StationAction },
    });
    assert.equal(before.code, 1, before.stderr);
    assert.match(
      before.stderr,
      /reached pull-request, and this winch does not have its action pull-request yet$/m,
    );

    // The items live in another repository than the code: the tracker follows
    // GITHUB_REPOSITORY, the pull requests follow origin.
    const extra = { GITHUB_REPOSITORY: "acme/tracker" };
    const recorded = new RecordedFetch(
      [...pullRequestRun(), readItem, ...stepFromOtherClone()],
      {
        apiUrl: "https://api.github.com",
        token: "test-token-not-for-the-agent",
      },
    );
    const one = await winch(["run", "6"], {
      cwd: r.work,
      env: envWith(agent.bin, extra),
      fetch: recorded.fetch,
      steps: STEPS_BEFORE_REVIEW,
    });
    assert.equal(one.code, 1, one.stderr);
    assert.match(
      one.stdout,
      /^Run: opened the pull request https:\/\/github\.com\/acme\/widgets\/pull\/7 for item 6$/m,
    );
    assert.match(
      one.stderr,
      /^winch run: the run of item 6 reached review \(round 1\), and this winch does not have the step review yet$/m,
    );
    const firstRequests = recorded.sent.length;

    const other = cloneBranch(r, BRANCH_6);
    githubOrigin(r, other);
    const two = await winch(["run", "6"], {
      cwd: other,
      env: envWith(agent.bin, extra),
      fetch: recorded.fetch,
      steps: STEPS_BEFORE_REVIEW,
    });
    assert.equal(two.code, 1, two.stderr);
    assert.deepEqual(
      recorded.sent
        .slice(firstRequests)
        .map((sent) => `${sent.method} ${sent.path}`),
      [`GET ${ISSUE}`],
      "the run from the fresh clone did more than read the item",
    );

    // A step from that clone finds both comments through the branch's record and overwrites
    // them (criterion 3 of #6, which #44 kept).
    const afterRun = recorded.sent.length;
    // Another plan than the first, so the attempt writes a fresh artifact.
    const again = runAgent(scratch, { plan: [{ phases: 3 }] });
    const three = await winch(["step", "plan", "#6"], {
      cwd: other,
      env: envWith(again.bin, extra),
      fetch: recorded.fetch,
    });
    assert.equal(three.code, 0, three.stderr);
    assert.equal(three.stderr, "");
    recorded.assertDone();
    assert.deepEqual(
      recorded.sent.slice(afterRun).filter((sent) => sent.method === "POST"),
      [],
      "the step from the fresh clone created something",
    );

    const record = parseRecord(
      readFileSync(join(other, FOLDER_6, RECORD_FILE), "utf8"),
    );
    assert.deepEqual(record.pullRequest, {
      id: "7",
      url: "https://github.com/acme/widgets/pull/7",
      metricsComment: "3003",
      openedEvent: "3001",
      reviewComments: [],
    });
    assert.equal(record.stateComment, "3002");
    assert.equal(record.counters.attempts, 5);
    assert.equal(readJournal(journalOf(other)).length, 1);
    assert.equal(
      `${git(r.origin, "show", `${BRANCH_6}:${FOLDER_6}/${RECORD_FILE}`)}\n`,
      readFileSync(join(other, FOLDER_6, RECORD_FILE), "utf8"),
    );
  });
});

/** A repository, one tracker and one host that live across the runs of a test. */
function world(
  files: Record<string, string> = {},
  host: MemoryHost = new MemoryHost(),
) {
  const r = makeRepos({ [SETUP_PATH]: MAIN_SETUP, ...files });
  repos.push(r);
  const tracker = trackerWith();
  return {
    r,
    tracker,
    host,
    run: async (
      behaviour: StandInBehaviour,
      options: { cwd?: string; env?: Record<string, string> } = {},
    ) => {
      const agent = standInAgent(scratch, behaviour);
      const result = await step(
        options.cwd ?? r.work,
        envWith(agent.bin, options.env),
        () => tracker,
        ["step", "plan", "1"],
        () => host,
      );
      return { ...result, agent };
    },
  };
}

function recordOn(r: Repos): ExecutionRecord {
  return parseRecord(`${onOrigin(r, `${ITEM_DIR}/${RECORD_FILE}`)}\n`);
}

function recordIn(dir: string): ExecutionRecord {
  return parseRecord(readFileSync(join(dir, ITEM_DIR, RECORD_FILE), "utf8"));
}

/** The files the item's branch on origin holds under the item folder. */
function itemFilesOn(r: Repos): string[] {
  return git(r.origin, "ls-tree", "-r", "--name-only", BRANCH, `${ITEM_DIR}/`)
    .split("\n")
    .map((path) => path.slice(ITEM_DIR.length + 1));
}

function remoteBranches(r: Repos): string[] {
  return git(
    r.origin,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads/winch/",
  )
    .split("\n")
    .filter((name) => name !== "");
}

/**
 * An earlier run took the item: origin's branch holds the requirements.md the take writes and
 * nothing else of the item. For a test whose first attempt must already find the item taken,
 * because it breaks the commit or the push that the take would make. Returns the branch's tip.
 */
function taken(w: { r: Repos }): string {
  seedBranch(w.r, { [`${ITEM_DIR}/requirements.md`]: takenRequirements() });
  return git(w.r.origin, "rev-parse", BRANCH);
}

/** Commits files on the item branch on origin from another clone, as someone else would. */
function commitOnBranch(r: Repos, files: Record<string, string>): void {
  const other = mkdtempSync(join(r.root, "someone-else-"));
  git(r.root, "clone", "--quiet", "--branch", BRANCH, r.origin, other);
  for (const [path, text] of Object.entries(files)) {
    writeFile(join(other, path), text);
  }
  git(other, "add", "--all");
  git(other, "commit", "--quiet", "-m", "Move the item branch on");
  git(other, "push", "--quiet", "origin", BRANCH);
}

/**
 * Someone else moves the item branch on origin, which the take pushed: the next run moves the
 * working tree to it.
 */
function moveBranchOn(r: Repos): void {
  commitOnBranch(r, { "unrelated.txt": "branch moved\n" });
}

const PLAN = withNoVision(completePlan());

describe("publishing: the item branch comes first (rule 1)", () => {
  it("creates the branch from the commit the setup was read from, not from the clone's own default branch", async () => {
    const w = world();
    writeFile(join(w.r.work, "local-only.txt"), "not pushed\n");
    git(w.r.work, "add", "local-only.txt");
    git(w.r.work, "commit", "--quiet", "-m", "Local only");
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    const base = git(w.r.origin, "rev-parse", "main");
    // The take, the attempt, and the record with the identifiers the attempt learned: the
    // take's commit is the first of the branch, and the attempt started from it.
    const take = git(w.r.origin, "rev-parse", `${BRANCH}~2`);
    assert.equal(
      git(w.r.origin, "log", "-1", "--format=%s", take),
      "Take item 1",
    );
    assert.equal(git(w.r.origin, "rev-parse", `${take}~1`), base);
    assert.equal(readJournal(journalOf(w.r.work))[0]?.commit, take);
    assert.equal(readJournal(journalOf(w.r.work))[0]?.setupVersion, base);
    assert.equal(git(w.r.work, "symbolic-ref", "--short", "HEAD"), BRANCH);
    assert.throws(() => onOrigin(w.r, "local-only.txt"));
  });

  it("starts a new branch at the setup's commit, not at a stale local branch the base already contains", async () => {
    const w = world();
    git(w.r.work, "branch", BRANCH);
    writeFile(join(w.r.work, "merged-later.txt"), "on main\n");
    git(w.r.work, "add", "merged-later.txt");
    git(w.r.work, "commit", "--quiet", "-m", "Move main on");
    git(w.r.work, "push", "--quiet", "origin", "HEAD:main");
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(onOrigin(w.r, "merged-later.txt"), "on main");
  });

  it("names a new branch after the item folder the base already holds, not after the title", async () => {
    const w = world({ ".winch/items/1-an-older-title/notes.md": "kept\n" });
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Branch: winch\/1-an-older-title$/m);
    assert.match(
      result.stdout,
      /^Item folder: \.winch\/items\/1-an-older-title$/m,
    );
    assert.equal(remoteBranches(w.r)[0], "winch/1-an-older-title");
  });

  it("takes the branch from the remote when the local branch is behind it", async () => {
    const w = world();
    seedBranch(w.r, {
      [`${ITEM_DIR}/notes.md`]: "from the remote\n",
      [`${ITEM_DIR}/requirements.md`]: takenRequirements(),
    });
    const remoteTip = git(w.r.origin, "rev-parse", BRANCH);
    git(w.r.work, "branch", BRANCH, "origin/main");
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(readJournal(journalOf(w.r.work))[0]?.commit, remoteTip);
    assert.equal(onOrigin(w.r, `${ITEM_DIR}/notes.md`), "from the remote");
    assert.equal(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`, PLAN);
  });

  it("refuses to start when the local and the remote branch have diverged, before any journal entry", async () => {
    const w = world();
    seedBranch(w.r, { "remote.txt": "remote\n" });
    const remoteTip = git(w.r.origin, "rev-parse", BRANCH);
    git(w.r.work, "switch", "--quiet", "-c", BRANCH, "origin/main");
    writeFile(join(w.r.work, "local.txt"), "local\n");
    git(w.r.work, "add", "local.txt");
    git(w.r.work, "commit", "--quiet", "-m", "Local");
    git(w.r.work, "switch", "--quiet", "main");
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /^winch step: the local branch winch\/1-add-a-greeting and origin\/winch\/1-add-a-greeting have diverged/,
    );
    assert.equal(existsSync(journalOf(w.r.work)), false);
    assert.equal(git(w.r.origin, "rev-parse", BRANCH), remoteTip);
  });

  for (const [what, change] of [
    [
      "an untracked file",
      (work: string) => writeFile(join(work, "notes.txt"), "mine\n"),
    ],
    [
      "a changed tracked file",
      (work: string) => writeFile(join(work, "README"), "changed\n"),
    ],
    [
      "a staged change",
      (work: string) => {
        writeFile(join(work, "staged.txt"), "staged\n");
        git(work, "add", "staged.txt");
      },
    ],
  ] as const) {
    it(`refuses to start with ${what} it would carry onto the branch, before any journal entry`, async () => {
      const w = world();
      change(w.r.work);
      const result = await w.run({ artifact: "write" });
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /^winch step: the working tree has changes that winch would carry onto winch\/1-add-a-greeting: \S+/,
      );
      assert.equal(existsSync(journalOf(w.r.work)), false);
      assert.equal(git(w.r.work, "symbolic-ref", "--short", "HEAD"), "main");
      assert.deepEqual(remoteBranches(w.r), []);
    });
  }

  it("lands on the same branch and folder when the title changed, from another clone too", async () => {
    const w = world();
    const one = await w.run({ artifact: "write" });
    assert.equal(one.code, 0, one.stderr);
    w.tracker.editTitle("1", "Say hello instead");

    const other = mkdtempSync(join(w.r.root, "fresh-"));
    git(w.r.root, "clone", "--quiet", w.r.origin, other);
    const two = await w.run(
      { artifact: "write", plan: completePlan("# Plan 2") },
      { cwd: other },
    );
    assert.equal(two.code, 0, two.stderr);
    assert.match(two.stdout, /^Branch: winch\/1-add-a-greeting$/m);
    assert.match(
      two.stdout,
      /^Item folder: \.winch\/items\/1-add-a-greeting$/m,
    );

    const three = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(three.code, 0, three.stderr);
    assert.deepEqual(remoteBranches(w.r), [BRANCH]);
    assert.deepEqual(
      git(w.r.origin, "ls-tree", "--name-only", BRANCH, ".winch/items/"),
      ITEM_DIR,
    );
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`,
      withNoVision(completePlan("# Plan 3")),
    );
    // Written once, at the take: the requirements keep the title the item was taken with.
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/requirements.md`)}\n`,
      readFileSync(join(w.r.work, ITEM_DIR, "requirements.md"), "utf8"),
    );
    assert.match(
      onOrigin(w.r, `${ITEM_DIR}/requirements.md`),
      /^# Add a greeting$/m,
    );
    assert.deepEqual(w.host.pulls, []);
    assert.equal(recordOn(w.r).counters.attempts, 3);
  });
});

describe("the item branch after a push that never succeeded", () => {
  it("keeps the local branch and its folder when the title changed before the push went through", async () => {
    const w = world();
    git(
      w.r.work,
      "config",
      "remote.origin.pushurl",
      join(w.r.work, "no-such-remote.git"),
    );
    // An earlier take stopped for a missing field; the person has added it since.
    await w.tracker.setSignal("1", "needs-human");
    // The take's push fails: its commit stays on the branch in this clone, no attempt starts,
    // and needs-human stays, because origin does not hold the take.
    const one = await w.run({ artifact: "write" });
    assert.equal(one.code, 1);
    assert.match(
      one.stderr,
      /^winch step: the take of item 1 is committed on winch\/1-add-a-greeting at [0-9a-f]+ in this clone only, and the working tree is on it: cannot push winch\/1-add-a-greeting to origin: [\s\S]*The next start in this clone pushes it before any step or station\n$/,
    );
    assert.deepEqual(remoteBranches(w.r), []);
    assert.equal(existsSync(journalOf(w.r.work)), false);
    assert.equal(existsSync(one.agent.recordPath), false);
    assert.ok((await w.tracker.read("1")).signals.includes("needs-human"));
    const take = git(w.r.work, "rev-parse", BRANCH);

    // The next start pushes the take before anything else; it fails again the same way.
    const again = await w.run({ artifact: "write" });
    assert.equal(again.code, 1);
    assert.match(
      again.stderr,
      /^winch step: the take of item 1 is committed on winch\/1-add-a-greeting at [0-9a-f]+ in this clone only: cannot push [\s\S]*The next start in this clone pushes it before any step or station\n$/,
    );
    assert.equal(existsSync(again.agent.recordPath), false);
    assert.ok((await w.tracker.read("1")).signals.includes("needs-human"));

    w.tracker.editTitle("1", "Say hello instead");
    git(w.r.work, "config", "--unset", "remote.origin.pushurl");
    const two = await w.run({ artifact: "write" });
    assert.equal(two.code, 0, two.stderr);
    // Pushed, and needs-human cleared, before the branch is entered for the attempt.
    const lines = two.stdout.split("\n");
    const pushed = lines.indexOf(
      `Take: item 1, taken in this clone only until now, pushed at ${take}`,
    );
    assert.ok(pushed >= 0, two.stdout);
    assert.ok(pushed < lines.indexOf("Branch: winch/1-add-a-greeting"));
    assert.equal(
      (await w.tracker.read("1")).signals.includes("needs-human"),
      false,
    );
    assert.deepEqual(remoteBranches(w.r), [BRANCH]);
    assert.equal(
      git(
        w.r.origin,
        "log",
        "--format=%s",
        "--reverse",
        `main..${BRANCH}`,
      ).split("\n")[0],
      "Take item 1",
    );
    assert.equal(recordOn(w.r).counters.attempts, 1);
  });
});

const FORGED_RECORD = `${JSON.stringify({
  format: "winch-execution-record",
  version: 1,
  item: "1",
  pullRequest: null,
  stateComment: "someone-elses-comment",
  counters: { attempts: 99, knownCostUsd: 0, unknownCostAttempts: 0 },
  publishing: null,
})}\n`;

describe("publishing: the execution record and winch's own files (rule 2)", () => {
  it("writes a versioned record with the item's counters, and counts every ended attempt", async () => {
    const w = world();
    const one = await w.run({ artifact: "write" });
    assert.equal(one.code, 0, one.stderr);
    const two = await w.run({ artifact: "write", exitCode: 3 });
    assert.equal(two.code, 1);
    const three = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
      output: null,
    });
    assert.equal(three.code, 0, three.stderr);
    const text = onOrigin(w.r, `${ITEM_DIR}/${RECORD_FILE}`);
    assert.match(text, /^ {2}"format": "winch-execution-record",$/m);
    assert.match(text, /^ {2}"version": 4,$/m);
    assert.deepEqual(recordOn(w.r).counters, {
      attempts: 3,
      knownCostUsd: 0.0246,
      unknownCostAttempts: 1,
    });
  });

  for (const [outcome, behaviour] of [
    ["completed", { artifact: "write" }],
    ["failed", { artifact: "write", exitCode: 3 }],
  ] as const) {
    it(`commits the record and the requirements as winch wrote them when the agent changed both (${outcome})`, async () => {
      const w = world();
      const result = await w.run({
        ...behaviour,
        alsoWrite: {
          [`${ITEM_DIR}/${RECORD_FILE}`]: FORGED_RECORD,
          [`${ITEM_DIR}/requirements.md`]: "# Something else\n",
        },
      });
      assert.equal(result.code, outcome === "completed" ? 0 : 1, result.stderr);
      assert.match(result.stdout, new RegExp(`^Outcome: ${outcome}`, "m"));
      for (const file of [RECORD_FILE, "requirements.md"]) {
        assert.match(
          result.stderr,
          new RegExp(
            `the agent changed winch's own file ${ITEM_DIR}/${file.replace(".", "\\.")}; winch wrote it again`,
          ),
        );
      }
      const record = recordOn(w.r);
      assert.equal(record.counters.attempts, 1);
      assert.notEqual(record.stateComment, "someone-elses-comment");
      assert.match(
        onOrigin(w.r, `${ITEM_DIR}/requirements.md`),
        /^# Add a greeting$/m,
      );
      // The working tree holds winch's files too, so nothing of the agent's is left to commit.
      assert.equal(
        readFileSync(join(w.r.work, ITEM_DIR, RECORD_FILE), "utf8"),
        `${onOrigin(w.r, `${ITEM_DIR}/${RECORD_FILE}`)}\n`,
      );
    });
  }

  it("keeps its own end of the attempt when the agent appended one to the journal", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      exitCode: 3,
      journal: "forge-end",
    });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /the agent changed winch's own file \.winch-metrics\/journal\.jsonl; winch wrote it again/,
    );
    const lines = journalLines(w.r.work);
    assert.deepEqual(
      lines.map((line) => [
        line.kind,
        line.outcome ?? null,
        line.costUsd ?? null,
      ]),
      [
        ["start", null, null],
        ["end", "failed", 0.0123],
      ],
    );
    const [attempt] = readJournal(journalOf(w.r.work));
    assert.equal(attempt?.outcome, "failed");
    assert.equal(attempt?.failureCause, "agent-exit");
  });

  it("gives back the journal lines the agent removed", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    const before = readFileSync(journalOf(w.r.work), "utf8");
    const result = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
      journal: "truncate",
    });
    assert.equal(result.code, 0, result.stderr);
    const after = readFileSync(journalOf(w.r.work), "utf8");
    assert.ok(after.startsWith(before));
    assert.equal(readJournal(journalOf(w.r.work)).length, 2);
  });

  it("replaces a link the agent put in place of one of winch's files, and writes nothing through it", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      linkOutside: [
        `${ITEM_DIR}/${RECORD_FILE}`,
        `${ITEM_DIR}/requirements.md`,
        ".winch-metrics/journal.jsonl",
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      readFileSync(join(result.agent.bin, "outside", "target"), "utf8"),
      "outside\n",
    );
    for (const file of [
      `${ITEM_DIR}/${RECORD_FILE}`,
      `${ITEM_DIR}/requirements.md`,
      ".winch-metrics/journal.jsonl",
    ]) {
      assert.ok(lstatSync(join(w.r.work, file)).isFile(), file);
      assert.match(
        result.stderr,
        new RegExp(
          `removed ${file.replaceAll(".", "\\.")}, which stood in the way`,
        ),
      );
    }
    assert.equal(readJournal(journalOf(w.r.work))[0]?.outcome, "completed");
    assert.equal(recordOn(w.r).counters.attempts, 1);
  });
});

describe("publishing: winch never writes through a link (rule 2)", () => {
  const outsideText = "outside, not winch's\n";
  // A link that arrives with a branch someone pushed.
  // Where the take is looked for, a link cannot be read; elsewhere winch refuses to write.
  for (const [path, refusal] of [
    [`${ITEM_DIR}/requirements.md`, "read"],
    [`${ITEM_DIR}/${RECORD_FILE}`, "write"],
    [ITEM_DIR, "read"],
    [".winch/items", "read"],
    [".winch", "read"],
  ] as const) {
    it(`stops before anything is written when ${path} on the branch is a link`, async () => {
      const w = world();
      const outside = join(mkdtempSync(join(scratch, "outside-")), "target");
      writeFile(outside, outsideText);
      const dir = mkdtempSync(join(w.r.root, "pusher-"));
      git(w.r.root, "clone", "--quiet", w.r.origin, dir);
      git(dir, "switch", "--quiet", "-c", BRANCH);
      rmSync(join(dir, path), { recursive: true, force: true });
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      symlinkSync(outside, join(dir, path));
      git(dir, "add", "--all");
      git(dir, "commit", "--quiet", "-m", "A link");
      git(dir, "push", "--quiet", "origin", BRANCH);

      const result = await w.run({ artifact: "write" });
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        new RegExp(
          refusal === "read"
            ? `^winch step: ${ITEM_DIR}/requirements\\.md on ${BRANCH} cannot be read: ${path.replaceAll(".", "\\.")} is a symbolic link\n$`
            : `^winch step: winch does not write \\S+: ${path.replaceAll(".", "\\.")} is a symbolic link`,
        ),
      );
      assert.equal(readFileSync(outside, "utf8"), outsideText);
      assert.equal(existsSync(journalOf(w.r.work)), false);
      assert.throws(() => result.agent.record(), /ENOENT/);
    });
  }

  // A link in the clone itself, on the branch winch does not have to move.
  for (const path of [
    ".winch-metrics",
    ".winch-metrics/journal.jsonl",
    ".winch-metrics/.gitignore",
  ]) {
    it(`stops before anything is written when ${path} in the clone is a link`, async () => {
      const w = world();
      seedBranch(w.r, { "notes.txt": "on the branch\n" });
      git(w.r.work, "fetch", "--quiet", "origin");
      git(w.r.work, "switch", "--quiet", BRANCH);
      const outside = join(mkdtempSync(join(scratch, "outside-")), "target");
      writeFile(outside, outsideText);
      mkdirSync(dirname(join(w.r.work, path)), { recursive: true });
      symlinkSync(outside, join(w.r.work, path));

      const result = await w.run({ artifact: "write" });
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        new RegExp(
          `^winch step: winch does not write \\S+: ${path.replaceAll(".", "\\.")} is a symbolic link`,
        ),
      );
      assert.equal(readFileSync(outside, "utf8"), outsideText);
      assert.equal(existsSync(join(w.r.work, ITEM_DIR)), false);
      assert.throws(() => result.agent.record(), /ENOENT/);
    });
  }
});

function breakPush(work: string): void {
  git(
    work,
    "config",
    "remote.origin.pushurl",
    join(work, "no-such-remote.git"),
  );
}

function mendPush(work: string): void {
  git(work, "config", "--unset", "remote.origin.pushurl");
}

/** The bodies of the state comments on item 1: every comment but the event comments. */
function stateComments(w: ReturnType<typeof world>): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => comment.body as string)
    .filter((body) => body.startsWith("### winch state"));
}

function eventComments(w: ReturnType<typeof world>): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => comment.body as string)
    .filter((body) => body.startsWith("### Pull request opened"));
}

describe("publishing after a failed attempt (rule 3)", () => {
  it("pushes winch's own files only, opens no pull request and counts the attempt", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      exitCode: 3,
      alsoWrite: {
        "src/left-behind.ts": "export {};\n",
        [`${ITEM_DIR}/notes.md`]: "n\n",
      },
    });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^Outcome: failed \(agent-exit\)$/m);
    assert.deepEqual(itemFilesOn(w.r).sort(), [RECORD_FILE, "requirements.md"]);
    assert.throws(() => onOrigin(w.r, "src/left-behind.ts"));
    assert.deepEqual(w.host.pulls, []);
    assert.deepEqual(w.tracker.links("1"), []);
    assert.deepEqual(eventComments(w), []);
    assert.equal(stateComments(w).length, 1);
    assert.match(
      stateComments(w)[0] ?? "",
      /^- \*\*Outcome:\*\* failed\\: agent-exit$/m,
    );
    const record = recordOn(w.r);
    assert.equal(record.counters.attempts, 1);
    assert.equal(record.counters.knownCostUsd, 0.0123);
    assert.equal(record.pullRequest, null);
    assert.equal(record.publishing, null);
  });

  it("reports a failed push on stderr and keeps the attempt's own outcome and cause", async () => {
    const w = world();
    const seeded = taken(w);
    breakPush(w.r.work);
    const result = await w.run({ artifact: "none" });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^Outcome: failed \(no-artifact\)$/m);
    assert.match(
      result.stderr,
      /the record of this attempt did not reach origin: cannot push winch\/1-add-a-greeting/,
    );
    assert.equal(
      readJournal(journalOf(w.r.work))[0]?.failureCause,
      "no-artifact",
    );
    assert.equal(git(w.r.origin, "rev-parse", BRANCH), seeded);
    // The record is committed in the clone, so the next push carries it.
    assert.equal(recordIn(w.r.work).counters.attempts, 1);
  });
});

/**
 * Opens the item's pull request with winch's own action, as a run does after the last phase, so
 * that the item has one before its next step. `winch step plan` stands for that step here: the
 * steps that follow the pull request in a run, review and fix, are not built yet.
 */
async function pullRequestOf(
  w: ReturnType<typeof world>,
  cwd = w.r.work,
): Promise<string> {
  let stderr = "";
  const io = {
    stdout: () => {},
    stderr: (text: string) => {
      stderr += text;
    },
  };
  const agent = standInAgent(scratch, { artifact: "none" });
  const session = await openItem(
    "1",
    {
      cwd,
      env: envWith(agent.bin),
      tracker: () => w.tracker,
      host: () => w.host,
    },
    io,
  );
  await openPullRequest(session, io);
  assert.equal(w.host.pulls.length, 1, stderr);
  return stderr;
}

describe("publishing after a completed attempt (rule 4)", () => {
  it("commits exactly the bytes the check read, past the clone's filters", async () => {
    const w = world({ ".gitattributes": "*.md filter=shout\n" });
    git(w.r.work, "config", "filter.shout.clean", "tr a-z A-Z");
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`, PLAN);
    assert.match(
      onOrigin(w.r, `${ITEM_DIR}/requirements.md`),
      /^# Add a greeting$/m,
    );
  });

  // Until #44 a completed plan opened the pull request here; the run's action `pull-request`
  // opens it after the last phase, below "the pull request after the last phase (#44)".
  it("opens no pull request, links nothing and posts no opened event after plan (#44)", async () => {
    const w = world();
    const one = await w.run({ artifact: "write" });
    assert.equal(one.code, 0, one.stderr);
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.doesNotMatch(`${one.stdout}${two.stdout}`, /^Pull request:/m);
    assert.deepEqual(w.host.pulls, []);
    assert.deepEqual(w.tracker.links("1"), []);
    assert.deepEqual(eventComments(w), []);
    assert.equal(stateComments(w).length, 1);
    const record = recordOn(w.r);
    assert.equal(record.publishing, null);
    assert.equal(record.pullRequest, null);
    assert.equal(record.counters.attempts, 2);
  });

  for (const [what, arm, mend] of [
    [
      "a push",
      (w: ReturnType<typeof world>) => breakPush(w.r.work),
      (w: ReturnType<typeof world>) => mendPush(w.r.work),
    ],
    ["a commit", () => {}, () => {}],
  ] as const) {
    it(`fails with publish-failed when ${what} fails, and a second run with the same artifact completes`, async () => {
      const w = world();
      taken(w);
      arm(w);
      const env: Record<string, string> =
        what === "a commit"
          ? { GIT_AUTHOR_NAME: "", GIT_COMMITTER_NAME: "" }
          : {};
      const one = await w.run({ artifact: "write" }, { env });
      assert.equal(one.code, 1, one.stdout);
      assert.match(one.stdout, /^Outcome: failed \(publish-failed\)$/m);
      const [first] = readJournal(journalOf(w.r.work));
      assert.equal(first?.outcome, "failed");
      assert.equal(first?.failureCause, "publish-failed");
      assert.equal(first?.costUsd, 0.0123);
      assert.equal(recordIn(w.r.work).counters.attempts, 1);
      assert.match(
        stateComments(w)[0] ?? "",
        /^- \*\*Outcome:\*\* failed\\: publish-failed$/m,
      );

      mend(w);
      const two = await w.run({ artifact: "write" });
      assert.equal(two.code, 0, two.stderr);
      assert.match(two.stdout, /^Outcome: completed$/m);
      assert.deepEqual(w.host.pulls, []);
      assert.deepEqual(w.tracker.links("1"), []);
      assert.deepEqual(eventComments(w), []);
      assert.equal(stateComments(w).length, 1);
      assert.equal(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`, PLAN);
      const record = recordOn(w.r);
      assert.equal(record.publishing, null);
      assert.equal(record.counters.attempts, 2);
      assert.deepEqual(
        readJournal(journalOf(w.r.work)).map((attempt) => attempt.outcome),
        ["failed", "completed"],
      );
    });
  }

  it("completes after a push failed when the next agent leaves the artifact untouched", async () => {
    const w = world();
    taken(w);
    breakPush(w.r.work);
    const one = await w.run({ artifact: "write" });
    assert.match(one.stdout, /^Outcome: failed \(publish-failed\)$/m);
    mendPush(w.r.work);
    const two = await w.run({ artifact: "none" });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`, PLAN);
    assert.equal(recordOn(w.r).publishing, null);
  });

  it("still calls an unchanged artifact stale once its publishing is done", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    const again = await w.run({ artifact: "write" });
    assert.equal(again.code, 1);
    assert.match(again.stdout, /^Outcome: failed \(stale-artifact\)$/m);
  });

  it("pushes the record of a stale attempt of a step that does not attempt it again, unlike a stale fix (#46)", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    assert.equal(recordOn(w.r).counters.attempts, 1);
    const tip = git(w.r.origin, "rev-parse", BRANCH);
    // plan does not list stale-artifact in its retry, so the attempt ends as it always did: the
    // record, with the attempt counted, is committed and pushed (test/fix.test.ts has the fix).
    assert.equal(STEPS.plan?.retry?.includes("stale-artifact"), false);
    const again = await w.run({ artifact: "write" });
    assert.equal(again.code, 1);
    assert.match(again.stdout, /^Outcome: failed \(stale-artifact\)$/m);
    assert.notEqual(git(w.r.origin, "rev-parse", BRANCH), tip);
    assert.equal(recordOn(w.r).counters.attempts, 2);
    assert.equal(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`, PLAN);
  });

  it("shows the attempt that just ended, with its final outcome, in the metrics comment of a pull request the item already has", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    await pullRequestOf(w);
    breakPush(w.r.work);
    const result = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(result.code, 1);
    const [comment] = w.host.pulls[0]?.comments ?? [];
    assert.match(comment?.body ?? "", /\| failed\\: publish-failed \|$/m);
    assert.match(comment?.body ?? "", /^- \*\*Attempts:\*\* 2$/m);
  });
});

describe("publishing: comments never fail a step (rule 5)", () => {
  it("leaves the step completed when a comment cannot be written, and the next run writes it", async () => {
    const w = world();
    w.tracker.fail("state");
    const zero = await w.run({ artifact: "write" });
    assert.equal(zero.code, 0, zero.stderr);
    assert.match(
      zero.stderr,
      /the state comment on item 1 was not written: state failed on purpose; the next step writes it/,
    );
    // Neither comment of the pull request's action is written either: both identifiers stay
    // null, and the next step writes each from null.
    w.tracker.fail("state");
    w.host.fail("comment");
    const action = await pullRequestOf(w);
    assert.match(
      action,
      /the state comment on item 1 was not written: state failed on purpose; the next step writes it/,
    );
    assert.match(
      action,
      /the metrics comment on \S+ was not written: comment failed on purpose; the next step writes it/,
    );
    assert.equal(stateComments(w).length, 0);
    assert.equal(w.host.pulls[0]?.comments.length, 0);
    assert.equal(recordOn(w.r).stateComment, null);
    assert.equal(recordOn(w.r).pullRequest?.metricsComment, null);

    const one = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(one.code, 0, one.stderr);
    assert.equal(one.stderr, "");
    assert.equal(stateComments(w).length, 1);
    assert.equal(w.host.pulls[0]?.comments.length, 1);
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(stateComments(w).length, 1);
    assert.equal(w.host.pulls[0]?.comments.length, 1);
    assert.match(stateComments(w)[0] ?? "", /^- \*\*Attempts:\*\* 3$/m);
    assert.match(
      w.host.pulls[0]?.comments[0]?.body ?? "",
      /^- \*\*Attempts:\*\* 3$/m,
    );
  });

  it("leaves the step completed when a comment it overwrites cannot be written, and the next run writes it", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    await pullRequestOf(w);
    w.tracker.fail("state");
    w.host.fail("comment");
    const one = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(one.code, 0, one.stderr);
    assert.match(one.stdout, /^Outcome: completed$/m);
    assert.match(
      one.stderr,
      /the state comment on item 1 was not written: state failed on purpose; the next step writes it/,
    );
    assert.match(
      one.stderr,
      /the metrics comment on \S+ was not written: comment failed on purpose; the next step writes it/,
    );
    assert.match(stateComments(w)[0] ?? "", /^- \*\*Attempts:\*\* 1$/m);
    assert.match(
      w.host.pulls[0]?.comments[0]?.body ?? "",
      /^- \*\*Attempts:\*\* 1$/m,
    );

    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(two.stderr, "");
    assert.equal(stateComments(w).length, 1);
    assert.equal(w.host.pulls[0]?.comments.length, 1);
    assert.match(stateComments(w)[0] ?? "", /^- \*\*Attempts:\*\* 3$/m);
    assert.match(
      w.host.pulls[0]?.comments[0]?.body ?? "",
      /^- \*\*Attempts:\*\* 3$/m,
    );
  });

  it("writes a new state comment when the stored one is gone", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    const gone = recordOn(w.r).stateComment ?? "";
    w.tracker.deleteComment("1", gone);
    const result = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stderr,
      new RegExp(
        `the state comment on item 1 \\(${gone}\\) cannot be found; winch writes a new one`,
      ),
    );
    assert.equal(stateComments(w).length, 1);
    assert.notEqual(recordOn(w.r).stateComment, gone);
  });

  it("gets the identifiers it learned after its push onto the remote branch in the same run", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    const record = recordOn(w.r);
    assert.equal(record.stateComment, stateCommentId(w));
    assert.equal(
      git(w.r.work, "rev-parse", BRANCH),
      git(w.r.origin, "rev-parse", BRANCH),
    );
  });
});

function stateCommentId(w: ReturnType<typeof world>): string | undefined {
  return w.tracker
    .comments("1")
    .find((comment) => (comment.body as string).startsWith("### winch state"))
    ?.id;
}

const OWN_ON_BRANCH = [
  `${ITEM_DIR}/${RECORD_FILE}`,
  `${ITEM_DIR}/plan.md`,
  `${ITEM_DIR}/requirements.md`,
];

/** The paths origin's item branch changed against main, and the subjects of its own commits. */
function branchOnOrigin(r: Repos) {
  return {
    paths: git(r.origin, "diff", "--name-only", `main...${BRANCH}`)
      .split("\n")
      .sort(),
    commits: git(r.origin, "log", "--format=%an: %s", `main..${BRANCH}`).split(
      "\n",
    ),
  };
}

describe("an agent that commits or moves HEAD (review of #18, finding 1)", () => {
  it("never lets a commit of the agent reach origin, in that run or the next", async () => {
    const w = world();
    // The agent stays inside the plan's boundary and commits what it wrote.
    const one = await w.run({
      artifact: "write",
      git: [
        ["add", "--all"],
        ["commit", "--quiet", "-m", "Agent commit"],
      ],
    });
    assert.equal(one.code, 0, one.stderr);
    const moved = /winch\/1-add-a-greeting was moved to ([0-9a-f]{40})/.exec(
      one.stderr,
    );
    assert.ok(moved, one.stderr);
    const agentCommit = moved[1] ?? "";
    // winch's commits reached origin, the agent's did not.
    assert.match(branchOnOrigin(w.r).commits.join("\n"), /^winch test: /m);
    for (const commit of branchOnOrigin(w.r).commits) {
      assert.match(commit, /^winch test: /);
    }
    assert.throws(() =>
      git(w.r.origin, "cat-file", "-e", `${agentCommit}^{commit}`),
    );
    // The index is back at winch's commits, which hold what the agent committed: nothing is left.
    assert.equal(
      git(w.r.work, "status", "--porcelain", "--untracked-files=all"),
      "",
    );
    // The agent's commit is still in the clone, named on stderr.
    assert.equal(
      git(w.r.work, "log", "-1", "--format=%s", agentCommit),
      "Agent commit",
    );
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
      git: [
        ["add", "--all"],
        ["commit", "--quiet", "-m", "Agent commit 2"],
      ],
    });
    assert.equal(two.code, 0, two.stderr);
    assert.deepEqual(w.host.pulls, []);
    const { paths, commits } = branchOnOrigin(w.r);
    assert.deepEqual(paths, OWN_ON_BRANCH);
    for (const commit of commits) assert.match(commit, /^winch test: /);
    assert.throws(() =>
      git(w.r.origin, "cat-file", "-e", `${agentCommit}^{commit}`),
    );
  });

  it("never lets a commit of the agent reach origin when the agent also committed files outside the plan's boundary", async () => {
    const w = world();
    const one = await w.run({
      artifact: "write",
      alsoWrite: {
        "agent-file.txt": "from the agent\n",
        ".github/workflows/agent.yml": "on: push\n",
      },
      git: [
        ["add", "--all"],
        ["commit", "--quiet", "-m", "Agent commit"],
      ],
    });
    // A plan may change only plan.md (#41): the two other files put the attempt out of bounds.
    assert.equal(one.code, 1, one.stderr);
    assert.match(one.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    // Origin holds the take, pushed before the attempt (#38), and nothing of the attempt.
    assert.equal(
      git(w.r.origin, "log", "--format=%s", `main..${BRANCH}`),
      "Take item 1",
    );
    const moved = /winch\/1-add-a-greeting was moved to ([0-9a-f]{40})/.exec(
      one.stderr,
    );
    assert.ok(moved, one.stderr);
    // The index is back at the start: what the agent committed is untracked, not staged, and
    // the item's files, of which nothing was committed, stay in the working tree.
    assert.deepEqual(
      git(w.r.work, "status", "--porcelain", "--untracked-files=all")
        .split("\n")
        .sort(),
      [
        "?? .github/workflows/agent.yml",
        `?? ${ITEM_DIR}/plan.md`,
        "?? agent-file.txt",
        // The record is the take's, with this attempt counted in the working tree (`git()`
        // trims the space before the M of the first line).
        `M ${ITEM_DIR}/${RECORD_FILE}`,
      ],
    );
    // The agent's commit is still in the clone, named on stderr.
    assert.equal(
      git(w.r.work, "log", "-1", "--format=%s", moved[1] ?? ""),
      "Agent commit",
    );
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.deepEqual(w.host.pulls, []);
    const { paths, commits } = branchOnOrigin(w.r);
    assert.deepEqual(paths, OWN_ON_BRANCH);
    for (const commit of commits) assert.match(commit, /^winch test: /);
  });

  it("judges an agent that commits its plan by the plan, and completes on the first run", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      git: [
        ["add", "--all"],
        ["commit", "--quiet", "-m", "Agent commit"],
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Outcome: completed$/m);
    assert.deepEqual(w.host.pulls, []);
    assert.equal(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`, PLAN);
    assert.deepEqual(branchOnOrigin(w.r).paths, OWN_ON_BRANCH);
  });

  it("keeps the attempt's own outcome when the agent that committed also failed", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      exitCode: 1,
      alsoWrite: { "agent-file.txt": "from the agent\n" },
      git: [
        ["add", "--all"],
        ["commit", "--quiet", "-m", "Agent commit"],
      ],
    });
    assert.match(result.stdout, /^Outcome: failed \(agent-exit\)$/m);
    assert.match(result.stderr, /was moved to [0-9a-f]{40}/);
    assert.throws(() => onOrigin(w.r, "agent-file.txt"));
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.throws(() => onOrigin(w.r, "agent-file.txt"));
    assert.deepEqual(branchOnOrigin(w.r).paths, OWN_ON_BRANCH);
  });

  for (const [what, commands, said] of [
    ["checks out main", [["checkout", "--quiet", "main"]], /HEAD was on main/],
    [
      "detaches HEAD",
      [["checkout", "--quiet", "--detach"]],
      /HEAD was detached at [0-9a-f]{40}/,
    ],
    [
      "detaches HEAD and deletes the branch",
      [
        ["checkout", "--quiet", "--detach"],
        ["branch", "--quiet", "-D", BRANCH],
      ],
      /winch\/1-add-a-greeting was deleted/,
    ],
    [
      "points the branch at another commit",
      [
        ["checkout", "--quiet", "--detach"],
        ["commit", "--quiet", "--allow-empty", "-m", "Elsewhere"],
        ["branch", "--quiet", "-f", BRANCH, "HEAD"],
        ["checkout", "--quiet", BRANCH],
      ],
      /winch\/1-add-a-greeting was moved to [0-9a-f]{40}/,
    ],
  ] as const) {
    it(`puts HEAD and the branch back when the agent ${what}, and the next run does not refuse`, async () => {
      const w = world();
      const one = await w.run({
        artifact: "write",
        git: commands.map((command) => [...command]),
      });
      assert.equal(one.code, 0, one.stderr);
      assert.match(one.stderr, said);
      assert.equal(
        git(w.r.work, "symbolic-ref", "HEAD"),
        `refs/heads/${BRANCH}`,
      );
      assert.equal(
        git(w.r.work, "status", "--porcelain", "--untracked-files=all"),
        "",
      );
      const two = await w.run({
        artifact: "write",
        plan: completePlan("# Plan 2"),
      });
      assert.equal(two.code, 0, two.stderr);
      assert.deepEqual(w.host.pulls, []);
      assert.deepEqual(branchOnOrigin(w.r).paths, OWN_ON_BRANCH);
      for (const commit of branchOnOrigin(w.r).commits) {
        assert.match(commit, /^winch test: /);
      }
    });
  }

  it("commits nothing when the agent stages another file, and leaves the index alone", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      alsoWrite: { "agent-file.txt": "from the agent\n" },
      git: [["add", "agent-file.txt"]],
    });
    // A plan may change only plan.md (#41); staging the file hides nothing from the list.
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.match(result.stderr, /^ {2}"agent-file\.txt": /m);
    assert.doesNotMatch(result.stderr, /put HEAD/);
    // Origin holds the take, pushed before the attempt (#38), and nothing of the attempt.
    assert.equal(
      git(w.r.origin, "log", "--format=%s", `main..${BRANCH}`),
      "Take item 1",
    );
    assert.deepEqual(git(w.r.work, "status", "--porcelain").split("\n"), [
      // The record is the take's, with this attempt counted in the working tree (`git()`
      // trims the space before the M of the first line); the plan is not committed.
      `M ${ITEM_DIR}/${RECORD_FILE}`,
      "A  agent-file.txt",
      `?? ${ITEM_DIR}/plan.md`,
    ]);
  });
});

describe("winch's own files, each written again on its own (review of #18, finding 2)", () => {
  it("writes the journal again and keeps its own failed end when the agent also put a filled directory in place of requirements.md", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      exitCode: 1,
      journal: "forge-end",
      directories: [`${ITEM_DIR}/requirements.md`],
    });
    assert.match(result.stdout, /^Outcome: failed \(agent-exit\)$/m);
    assert.match(
      result.stderr,
      /the agent changed winch's own file \.winch\/items\/1-add-a-greeting\/requirements\.md; winch removed \.winch\/items\/1-add-a-greeting\/requirements\.md, which stood in the way/,
    );
    assert.match(
      result.stderr,
      /the agent changed winch's own file \.winch-metrics\/journal\.jsonl/,
    );
    const ends = journalLines(w.r.work).filter((line) => line.kind === "end");
    assert.equal(ends.length, 1);
    assert.equal(ends[0]?.outcome, "failed");
    assert.equal(ends[0]?.failureCause, "agent-exit");
    assert.match(
      onOrigin(w.r, `${ITEM_DIR}/requirements.md`),
      /^# Add a greeting$/m,
    );
  });

  it("never appends through a journal the agent turned into a link, also when another own file was a directory", async () => {
    const w = world();
    const result = await w.run({
      artifact: "write",
      linkOutside: [".winch-metrics/journal.jsonl"],
      directories: [`${ITEM_DIR}/requirements.md`],
    });
    assert.equal(result.code, 0, result.stderr);
    const target = join(result.agent.bin, "outside", "target");
    assert.equal(readFileSync(target, "utf8"), "outside\n");
    assert.ok(lstatSync(journalOf(w.r.work)).isFile());
    const lines = journalLines(w.r.work);
    assert.deepEqual(
      lines.map((line) => line.kind),
      ["start", "end"],
    );
    assert.equal(lines[1]?.outcome, "completed");
  });

  it("counts the attempt when the agent put a directory in place of the record, and the next run does not refuse", async () => {
    const w = world();
    const one = await w.run({
      artifact: "write",
      directories: [`${ITEM_DIR}/${RECORD_FILE}`],
    });
    assert.equal(one.code, 0, one.stderr);
    assert.equal(recordOn(w.r).counters.attempts, 1);
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(recordOn(w.r).counters.attempts, 2);
    assert.equal(
      journalLines(w.r.work).filter((line) => line.kind === "end").length,
      2,
    );
  });
});

describe("winch's own files it cannot write again (review of #18, finding 2)", () => {
  it("writes the others when it cannot write one, and names each it could not write", async () => {
    const w = world();
    const folder = join(w.r.work, ITEM_DIR);
    try {
      const result = await w.run({
        artifact: "write",
        exitCode: 1,
        journal: "forge-end",
        chmod: { [ITEM_DIR]: 0o555 },
      });
      assert.match(result.stdout, /^Outcome: failed \(agent-exit\)$/m);
      for (const file of ["requirements.md", RECORD_FILE]) {
        assert.match(
          result.stderr,
          new RegExp(
            `winch could not write its own file ${`${ITEM_DIR}/${file}`.replaceAll(".", "\\.")} again`,
          ),
        );
      }
      const ends = journalLines(w.r.work).filter((line) => line.kind === "end");
      assert.equal(ends.length, 1);
      assert.equal(ends[0]?.failureCause, "agent-exit");
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  for (const [exitCode, outcome] of [
    [1, "failed (agent-exit)"],
    [0, "failed (no-artifact)"],
  ] as const) {
    it(`ends with an outcome, not an exception, when the agent made the item folder unreadable and exited ${exitCode}`, async () => {
      const w = world();
      const folder = join(w.r.work, ITEM_DIR);
      try {
        const result = await w.run({
          artifact: "write",
          exitCode,
          journal: "forge-end",
          chmod: { [ITEM_DIR]: 0o000 },
        });
        assert.equal(result.code, 1, result.stderr);
        assert.match(
          result.stdout,
          new RegExp(`^Outcome: ${outcome.replace(/[()]/g, "\\$&")}$`, "m"),
        );
        for (const file of ["requirements.md", RECORD_FILE]) {
          assert.match(
            result.stderr,
            new RegExp(
              `winch could not write its own file ${`${ITEM_DIR}/${file}`.replaceAll(".", "\\.")} again`,
            ),
          );
        }
        const ends = journalLines(w.r.work).filter(
          (line) => line.kind === "end",
        );
        assert.equal(ends.length, 1);
        assert.equal(ends[0]?.outcome, "failed");
        assert.equal(`failed (${ends[0]?.failureCause})`, outcome);
      } finally {
        chmodSync(folder, 0o755);
      }
    });
  }

  it("appends no end to a journal it could not write again, and says so", async () => {
    const w = world();
    const metrics = join(w.r.work, ".winch-metrics");
    try {
      const result = await w.run({
        artifact: "write",
        chmod: { ".winch-metrics": 0o555 },
      });
      assert.match(result.stdout, /^Outcome: failed \(internal-error\)$/m);
      assert.match(
        result.stderr,
        /winch could not write its own file \.winch-metrics\/journal\.jsonl again/,
      );
      assert.match(
        result.stderr,
        /the end of attempt \S+ is not in the journal/,
      );
      assert.deepEqual(
        journalLines(w.r.work).map((line) => line.kind),
        ["start"],
      );
    } finally {
      chmodSync(metrics, 0o755);
    }
  });

  it("never appends into a journal that has another hard link", async () => {
    const w = world();
    const outside = join(mkdtempSync(join(scratch, "outside-")), "journal");
    writeFile(outside, "");
    mkdirSync(join(w.r.work, ".winch-metrics"), { recursive: true });
    writeFile(join(w.r.work, ".winch-metrics", ".gitignore"), "*\n");
    linkSync(outside, journalOf(w.r.work));
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(readFileSync(outside, "utf8"), "");
    assert.deepEqual(
      journalLines(w.r.work).map((line) => line.kind),
      ["start", "end"],
    );
  });
});

/** Starts a run whose agent waits, and sends SIGINT to this process once its start is recorded. */
async function interruptedRun(w: ReturnType<typeof world>) {
  const pending = w.run({ artifact: "write", hangMs: 20000 });
  const journal = journalOf(w.r.work);
  for (let tries = 0; tries < 400; tries += 1) {
    if (
      existsSync(journal) &&
      readFileSync(journal, "utf8").includes('"start"')
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  process.kill(process.pid, "SIGINT");
  return pending;
}

describe("winch's own files do not block a move (review of #18, finding 3)", () => {
  it("completes after an interrupted first attempt when the item branch moved on in between", async () => {
    const w = world();
    const one = await interruptedRun(w);
    assert.equal(one.code, 130, one.stderr);
    assert.match(one.stdout, /^Outcome: interrupted$/m);
    moveBranchOn(w.r);
    const two = await w.run({ artifact: "write" });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(onOrigin(w.r, "unrelated.txt"), "branch moved");
    assert.equal(recordOn(w.r).counters.attempts, 1);
  });

  it("keeps the count a failed commit could not keep when the item branch moved on in between", async () => {
    const w = world();
    taken(w);
    const one = await w.run(
      { artifact: "write", exitCode: 3 },
      { env: { GIT_AUTHOR_NAME: "", GIT_COMMITTER_NAME: "" } },
    );
    assert.match(one.stdout, /^Outcome: failed \(agent-exit\)$/m);
    assert.match(one.stderr, /did not reach origin/);
    rmSync(join(w.r.work, ITEM_DIR, "plan.md"));
    moveBranchOn(w.r);
    const two = await w.run({ artifact: "write" });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(onOrigin(w.r, "unrelated.txt"), "branch moved");
    assert.equal(recordOn(w.r).counters.attempts, 2);
  });

  it("carries a plan an interrupted attempt left, which the next attempt replaces (#39)", async () => {
    const w = world();
    const one = await interruptedRun(w);
    assert.equal(one.code, 130, one.stderr);
    writeFile(join(w.r.work, ITEM_DIR, "plan.md"), "# Half a plan\n");
    moveBranchOn(w.r);
    const two = await w.run({ artifact: "write" });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`, PLAN);
  });

  it("still refuses any other change it would carry", async () => {
    const w = world();
    const one = await interruptedRun(w);
    assert.equal(one.code, 130, one.stderr);
    writeFile(join(w.r.work, ITEM_DIR, "notes.md"), "# Half a note\n");
    moveBranchOn(w.r);
    const two = await w.run({ artifact: "write" });
    assert.equal(two.code, 1);
    assert.match(
      two.stderr,
      /changes that winch would carry onto winch\/1-add-a-greeting: \.winch\/items\/1-add-a-greeting\/notes\.md;/,
    );
    assert.doesNotMatch(
      two.stderr,
      /requirements\.md|execution-record\.json|plan\.md/,
    );
  });
});

/** A record as winch 0.0.1 wrote it: version 1, without the keys of version 2. */
function v1Record(
  attempts: number,
  extra: Record<string, unknown> = {},
  version: unknown = 1,
): string {
  return `${JSON.stringify(
    {
      format: "winch-execution-record",
      version,
      item: "1",
      pullRequest: null,
      stateComment: null,
      counters: {
        attempts,
        knownCostUsd: 0.5,
        unknownCostAttempts: 0,
      },
      publishing: null,
      ...extra,
    },
    null,
    2,
  )}\n`;
}

const RECORD_PATH = `${ITEM_DIR}/${RECORD_FILE}`;

/** The record on origin is version 4, carries version 1's counts on, and has the new keys empty. */
function assertUpgraded(r: Repos, attempts: number): void {
  const text = onOrigin(r, RECORD_PATH);
  assert.equal(JSON.parse(text).version, 4);
  const record = recordOn(r);
  assert.equal(record.counters.attempts, attempts);
  assert.equal(record.counters.knownCostUsd, 0.5123);
  assert.deepEqual(record.rounds, { planReview: [], codeReview: [] });
  assert.equal(record.admission, null);
  assert.deepEqual(record.phases, []);
  assert.equal(record.stopped, null);
}

describe("a version 1 record on each way winch reads a record (#35)", () => {
  it("from the working tree, when winch did not move it", async () => {
    const w = world();
    seedBranch(w.r, { [RECORD_PATH]: v1Record(1) });
    git(w.r.work, "fetch", "--quiet", "origin");
    git(w.r.work, "switch", "--quiet", BRANCH);
    // What winch 0.0.1 left after a commit that failed: a count the branch does not hold.
    writeFile(join(w.r.work, RECORD_PATH), v1Record(4));
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    // 5: the working tree's 4 and this attempt; the branch holds 1.
    assertUpgraded(w.r, 5);
  });

  it("from the commit the branch starts at, in a clone that holds no record", async () => {
    const w = world();
    seedBranch(w.r, { [RECORD_PATH]: v1Record(4) });
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assertUpgraded(w.r, 5);
  });

  it("from the copy set aside across a move, and an upgrade on the branch is not a change", async () => {
    const w = world();
    seedBranch(w.r, { [RECORD_PATH]: v1Record(1) });
    git(w.r.work, "fetch", "--quiet", "origin");
    git(w.r.work, "switch", "--quiet", BRANCH);
    writeFile(join(w.r.work, RECORD_PATH), v1Record(4));
    // Someone upgrades the branch's record to version 2 without changing what it says.
    const other = cloneBranch(w.r);
    writeFile(
      join(other, RECORD_PATH),
      serializeRecord(parseRecord(v1Record(1))),
    );
    git(other, "commit", "--quiet", "-am", "Upgrade the record");
    git(other, "push", "--quiet", "origin", BRANCH);
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assertUpgraded(w.r, 5);
  });

  it("from the copy set aside across a move, the branch's record wins when it changed", async () => {
    const w = world();
    seedBranch(w.r, { [RECORD_PATH]: v1Record(1) });
    git(w.r.work, "fetch", "--quiet", "origin");
    git(w.r.work, "switch", "--quiet", BRANCH);
    writeFile(join(w.r.work, RECORD_PATH), v1Record(4));
    const other = cloneBranch(w.r);
    writeFile(join(other, RECORD_PATH), v1Record(7));
    git(other, "commit", "--quiet", "-am", "Another clone counted");
    git(other, "push", "--quiet", "origin", BRANCH);
    const result = await w.run({ artifact: "write" });
    assert.equal(result.code, 0, result.stderr);
    assertUpgraded(w.r, 8);
  });
});

describe("a record of a version this winch does not read (#35)", () => {
  const V5 = v1Record(1, {}, 5);
  const REASON = `winch step: the execution record ${RECORD_PATH} cannot be used: it has version 5; this winch reads versions 1, 2, 3 and 4\n`;

  function assertNotStarted(
    w: ReturnType<typeof world>,
    result: Awaited<ReturnType<ReturnType<typeof world>["run"]>>,
    journal: number,
  ): void {
    assert.equal(result.code, 1);
    assert.equal(result.stderr, REASON);
    assert.equal(existsSync(result.agent.recordPath), false);
    assert.equal(journalLines(w.r.work).length, journal);
  }

  it("is refused on the branch, and the step does not start", async () => {
    const w = world();
    seedBranch(w.r, { [RECORD_PATH]: V5 });
    assertNotStarted(w, await w.run({ artifact: "write" }), 0);
    assert.equal(onOrigin(w.r, RECORD_PATH), V5.trimEnd());
  });

  it("is refused in the working tree, and the step does not start", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    writeFile(join(w.r.work, RECORD_PATH), V5);
    assertNotStarted(
      w,
      await w.run({ artifact: "write", plan: completePlan("# 2") }),
      2,
    );
    assert.equal(readFileSync(join(w.r.work, RECORD_PATH), "utf8"), V5);
  });

  it("is refused on the branch after a move, and again on the next run", async () => {
    const w = world();
    const one = await interruptedRun(w);
    assert.equal(one.code, 130, one.stderr);
    rmSync(join(w.r.work, ITEM_DIR, "plan.md"), { force: true });
    commitOnBranch(w.r, { [RECORD_PATH]: V5 });
    assertNotStarted(w, await w.run({ artifact: "write" }), 1);
    assertNotStarted(w, await w.run({ artifact: "write" }), 1);
    assert.equal(onOrigin(w.r, RECORD_PATH), V5.trimEnd());
  });

  it("is refused when set aside across a move, instead of falling back to the branch's record", async () => {
    const w = world();
    const one = await interruptedRun(w);
    assert.equal(one.code, 130, one.stderr);
    rmSync(join(w.r.work, ITEM_DIR, "plan.md"), { force: true });
    writeFile(join(w.r.work, RECORD_PATH), V5);
    moveBranchOn(w.r);
    const moved = git(w.r.origin, "rev-parse", BRANCH);
    assertNotStarted(w, await w.run({ artifact: "write" }), 1);
    assert.equal(git(w.r.origin, "rev-parse", BRANCH), moved);
    // Put back, so the next run refuses it again instead of losing it.
    assert.equal(readFileSync(join(w.r.work, RECORD_PATH), "utf8"), V5);
    assertNotStarted(w, await w.run({ artifact: "write" }), 1);
  });
});

const NOT_LAST = new RegExp(
  `^winch step: the execution record ${RECORD_PATH.replaceAll(".", "\\.")} in the working tree is not the one winch wrote last; ${BRANCH} holds that one, and winch goes on from it$`,
  "m",
);

/** A record that counts what winch did not: valid, of this item, version 2. */
function forgedRecord(attempts: number): string {
  return serializeRecord({
    ...parseRecord(v1Record(attempts)),
    counters: { attempts, knownCostUsd: 0, unknownCostAttempts: 0 },
  });
}

const NO_IDENTITY = { GIT_AUTHOR_NAME: "", GIT_COMMITTER_NAME: "" };

describe("a record winch did not write last (#20)", () => {
  it("is not counted from when the agent wrote it and kept winch from writing it again", async () => {
    const w = world();
    const folder = join(w.r.work, ITEM_DIR);
    try {
      const one = await w.run({
        artifact: "write",
        alsoWrite: { [RECORD_PATH]: forgedRecord(99) },
        chmod: { [ITEM_DIR]: 0o555 },
      });
      assert.equal(one.code, 1);
      assert.match(
        one.stderr,
        /winch could not write its own file \.winch\/items\/1-add-a-greeting\/execution-record\.json again/,
      );
    } finally {
      chmodSync(folder, 0o755);
    }
    assert.equal(recordOn(w.r).counters.attempts, 1);
    assert.equal(recordIn(w.r.work).counters.attempts, 99);
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.match(two.stderr, NOT_LAST);
    assert.equal(recordOn(w.r).counters.attempts, 2);
    assert.equal(recordIn(w.r.work).counters.attempts, 2);
  });

  it("keeps the count a failed commit could not keep, also across an interrupted attempt, without a move", async () => {
    const w = world();
    const seeded = taken(w);
    const one = await w.run(
      { artifact: "write", exitCode: 3 },
      { env: NO_IDENTITY },
    );
    assert.match(one.stdout, /^Outcome: failed \(agent-exit\)$/m);
    assert.match(one.stderr, /did not reach origin/);
    assert.equal(git(w.r.origin, "rev-parse", BRANCH), seeded);
    assert.equal(recordIn(w.r.work).counters.attempts, 1);
    const two = await interruptedRun(w);
    assert.equal(two.code, 130, two.stderr);
    const three = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(three.code, 0, three.stderr);
    assert.doesNotMatch(three.stderr, /not the one winch wrote last/);
    assert.equal(recordOn(w.r).counters.attempts, 2);
  });

  it("refuses with the path when the branch does not hold the record winch wrote last either, and goes on from the branch's once a person takes it", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    const two = await w.run(
      { artifact: "write", plan: completePlan("# Plan 2"), exitCode: 3 },
      { env: NO_IDENTITY },
    );
    assert.match(two.stderr, /did not reach origin/);
    // What winch counted only here, replaced afterwards by someone else.
    assert.equal(recordIn(w.r.work).counters.attempts, 2);
    writeFile(join(w.r.work, RECORD_PATH), forgedRecord(99));
    const journal = journalLines(w.r.work).length;
    const three = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(three.code, 1);
    assert.equal(
      three.stderr,
      `winch step: the execution record ${RECORD_PATH} is not the one winch wrote last in this working tree, and ${BRANCH} does not hold that one either: what winch counted only in this working tree is lost with it. To go on from the record ${BRANCH} holds, run \`git checkout HEAD -- ${RECORD_PATH}\`; to go on from a record you trust, commit it on ${BRANCH}\n`,
    );
    assert.equal(journalLines(w.r.work).length, journal);
    assert.equal(existsSync(three.agent.recordPath), false);
    assert.equal(recordIn(w.r.work).counters.attempts, 99);

    git(w.r.work, "checkout", "HEAD", "--", RECORD_PATH);
    const four = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 4"),
    });
    assert.equal(four.code, 0, four.stderr);
    assert.match(
      four.stderr,
      /^winch step: the execution record \S+ in the working tree is not the one winch wrote last; it is the one winch\/1-add-a-greeting holds, and winch goes on from it$/m,
    );
    // The branch's 1 and this attempt: the attempt counted only here is lost.
    assert.equal(recordOn(w.r).counters.attempts, 2);
  });

  it("goes on from a record a person commits on the item branch after a refusal", async () => {
    const w = world();
    taken(w);
    const one = await w.run(
      { artifact: "write", exitCode: 3 },
      { env: NO_IDENTITY },
    );
    assert.match(one.stderr, /did not reach origin/);
    writeFile(join(w.r.work, RECORD_PATH), forgedRecord(99));
    const two = await w.run({ artifact: "write" });
    assert.equal(two.code, 1);
    assert.match(
      two.stderr,
      new RegExp(
        `To go on from the record ${BRANCH} holds, remove ${RECORD_PATH.replaceAll(".", "\\.")}, as ${BRANCH} holds none; to go on from a record you trust, commit it on ${BRANCH}\\n$`,
      ),
    );
    writeFile(join(w.r.work, RECORD_PATH), forgedRecord(5));
    git(w.r.work, "add", RECORD_PATH);
    git(w.r.work, "commit", "--quiet", "-m", "Count what the journal shows");
    const three = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(three.code, 0, three.stderr);
    assert.equal(recordOn(w.r).counters.attempts, 6);
  });

  it("refuses a set-aside record winch did not write last across a move, puts it back, and starts anew once a person removes it", async () => {
    const w = world();
    taken(w);
    const folder = join(w.r.work, ITEM_DIR);
    try {
      const one = await w.run(
        {
          artifact: "write",
          exitCode: 3,
          alsoWrite: { [RECORD_PATH]: forgedRecord(99) },
          chmod: { [ITEM_DIR]: 0o555 },
        },
        { env: NO_IDENTITY },
      );
      assert.match(one.stdout, /^Outcome: failed \(agent-exit\)$/m);
    } finally {
      chmodSync(folder, 0o755);
    }
    rmSync(join(w.r.work, ITEM_DIR, "plan.md"));
    moveBranchOn(w.r);
    const moved = git(w.r.origin, "rev-parse", BRANCH);
    const two = await w.run({ artifact: "write" });
    assert.equal(two.code, 1);
    assert.match(
      two.stderr,
      new RegExp(
        `^winch step: the execution record ${RECORD_PATH.replaceAll(".", "\\.")} is not the one winch wrote last in this working tree, and ${BRANCH} does not hold that one either`,
      ),
    );
    assert.equal(git(w.r.origin, "rev-parse", BRANCH), moved);
    // Put back, so the next run refuses it again instead of going on from the branch's.
    assert.equal(recordIn(w.r.work).counters.attempts, 99);
    assert.equal((await w.run({ artifact: "write" })).code, 1);

    rmSync(join(w.r.work, RECORD_PATH));
    const four = await w.run({ artifact: "write" });
    assert.equal(four.code, 0, four.stderr);
    assert.match(
      four.stderr,
      /the working tree holds no execution record \S+, though winch wrote one last; nor does winch\/1-add-a-greeting, and winch starts a new record/,
    );
    assert.equal(onOrigin(w.r, "unrelated.txt"), "branch moved");
    assert.equal(recordOn(w.r).counters.attempts, 1);
  });

  it("goes on from the branch's record across a move when the commit it was on holds the one winch wrote last", async () => {
    const w = world();
    const folder = join(w.r.work, ITEM_DIR);
    try {
      await w.run({
        artifact: "write",
        alsoWrite: { [RECORD_PATH]: forgedRecord(99) },
        chmod: { [ITEM_DIR]: 0o555 },
      });
    } finally {
      chmodSync(folder, 0o755);
    }
    // The attempt failed for its own files, so only they were committed.
    rmSync(join(w.r.work, ITEM_DIR, "plan.md"));
    const other = cloneBranch(w.r);
    const elsewhere = await w.run(
      { artifact: "write", plan: completePlan("# Plan 2") },
      { cwd: other },
    );
    assert.equal(elsewhere.code, 0, elsewhere.stderr);
    const three = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(three.code, 0, three.stderr);
    assert.match(
      three.stderr,
      /the execution record \S+ in the working tree is not the one winch wrote last; a commit holds that one, and winch goes on from the record winch\/1-add-a-greeting holds/,
    );
    assert.equal(recordOn(w.r).counters.attempts, 3);
  });

  it("goes on from the branch's record when the record set aside across a move is the one the new start holds", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    const two = await w.run(
      { artifact: "write", plan: completePlan("# Plan 2"), exitCode: 3 },
      { env: NO_IDENTITY },
    );
    assert.match(two.stderr, /did not reach origin/);
    git(w.r.work, "checkout", "HEAD", "--", `${ITEM_DIR}/plan.md`);
    const other = cloneBranch(w.r);
    const elsewhere = await w.run(
      // No cost reported, so its record differs from the one winch wrote last here.
      {
        artifact: "write",
        plan: completePlan("# Plan elsewhere"),
        output: null,
      },
      { cwd: other },
    );
    assert.equal(elsewhere.code, 0, elsewhere.stderr);
    // A person takes the record origin's branch holds now, before the move.
    git(w.r.work, "fetch", "--quiet", "origin");
    git(w.r.work, "checkout", `origin/${BRANCH}`, "--", RECORD_PATH);
    git(w.r.work, "reset", "--quiet");
    const three = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(three.code, 0, three.stderr);
    assert.match(
      three.stderr,
      /^winch step: the execution record \S+ in the working tree is not the one winch wrote last; it is the one winch\/1-add-a-greeting holds, and winch goes on from it$/m,
    );
    assert.deepEqual(recordOn(w.r).counters, {
      attempts: 3,
      knownCostUsd: 0.0246,
      unknownCostAttempts: 1,
    });
  });

  for (const [what, put] of [
    ["other content", (trace: string) => writeFile(trace, "not a blob id\n")],
    [
      "a directory",
      (trace: string) => mkdirSync(join(trace, "inside"), { recursive: true }),
    ],
    [
      "a link to a file that names the working tree's record",
      (trace: string, work: string) => {
        const id = git(work, "hash-object", "--no-filters", RECORD_PATH);
        const target = join(mkdtempSync(join(scratch, "trace-")), "id");
        writeFile(target, `${id}\n`);
        symlinkSync(target, trace);
      },
    ],
  ] as const) {
    it(`takes ${what} at the trace's path as a trace that names another record`, async () => {
      const w = world();
      taken(w);
      const one = await w.run(
        { artifact: "write", exitCode: 3 },
        { env: NO_IDENTITY },
      );
      assert.match(one.stderr, /did not reach origin/);
      const trace = join(w.r.work, ".git", "winch", "records", "1");
      rmSync(trace);
      put(trace, w.r.work);
      const two = await w.run({ artifact: "write" });
      assert.equal(two.code, 1);
      assert.match(
        two.stderr,
        new RegExp(
          `^winch step: the execution record ${RECORD_PATH.replaceAll(".", "\\.")} is not the one winch wrote last in this working tree, and ${BRANCH} does not hold that one either`,
        ),
      );
      assert.equal(recordIn(w.r.work).counters.attempts, 1);
    });
  }

  it("names its trace when it cannot write it again, and the next run goes on from the branch's record", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    const records = join(w.r.work, ".git", "winch", "records");
    try {
      const two = await w.run({
        artifact: "write",
        plan: completePlan("# Plan 2"),
        chmod: { ".git/winch/records": 0o555 },
      });
      assert.match(two.stdout, /^Outcome: failed \(internal-error\)$/m);
      assert.match(
        two.stderr,
        /^winch step: winch could not write its own file \.git\/winch\/records\/1 again: /m,
      );
      assert.match(
        two.stderr,
        /^winch step: winch could not write \.git\/winch\/records\/1, its trace of the execution record: /m,
      );
    } finally {
      chmodSync(records, 0o755);
    }
    assert.equal(recordOn(w.r).counters.attempts, 2);
    const three = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 3"),
    });
    assert.equal(three.code, 0, three.stderr);
    assert.equal(recordOn(w.r).counters.attempts, 3);
  });
});

/** A host that turns the journal into a directory when the pull request is looked for. */
class JournalBreakingHost extends MemoryHost {
  journal: string | null = null;

  override async findOpenPullRequest(branch: string, base: string) {
    if (this.journal !== null) {
      rmSync(this.journal);
      mkdirSync(this.journal);
      this.journal = null;
    }
    return super.findOpenPullRequest(branch, base);
  }
}

describe("the metrics comment without the journal (#20)", () => {
  // Until #44 the step's own publishing asked the host for the pull request between the agent
  // and the journal's read, and this host broke the journal there. No step asks the host for a
  // pull request any more; the action `pull-request` does, and reads the journal after it.
  it("is not written when the pull request opens and the journal cannot be read, and the next step writes it", async () => {
    const host = new JournalBreakingHost();
    const w = world({}, host);
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    const journal = journalOf(w.r.work);
    host.journal = journal;
    const stderr = await pullRequestOf(w);
    assert.match(
      stderr,
      /^winch run: the metrics comment on https:\/\/host\.example\/acme\/widgets\/pull\/1 is not written without the journal \([^\n]*\); the next step that can read it writes it$/m,
    );
    assert.equal(host.pulls[0]?.comments.length, 0);
    assert.equal(recordOn(w.r).pullRequest?.metricsComment, null);

    rmSync(journal, { recursive: true });
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    assert.equal(two.code, 0, two.stderr);
    assert.equal(host.pulls[0]?.comments.length, 1);
    assert.match(
      host.pulls[0]?.comments[0]?.body ?? "",
      /^- \*\*Attempts:\*\* 2$/m,
    );
    assert.equal(
      recordOn(w.r).pullRequest?.metricsComment,
      host.pulls[0]?.comments[0]?.id,
    );
  });

  it("does not read the journal for a metrics comment before there is a pull request", async () => {
    const w = world();
    const journal = join(w.r.work, ".winch-metrics", "journal.jsonl");
    // Origin's own hook turns the journal into a directory when the step's push arrives, after
    // winch wrote its own files again and before the end of the attempt is written: the end
    // cannot be written, and the journal cannot be read.
    const hook = join(w.r.origin, "hooks", "post-receive");
    writeFile(hook, `#!/bin/sh\nrm -f '${journal}' && mkdir '${journal}'\n`);
    chmodSync(hook, 0o755);
    const one = await w.run({ artifact: "write" });
    rmSync(hook);
    assert.match(
      one.stderr,
      /^winch step: the end of attempt \S+ could not be written to the journal: /m,
    );
    assert.doesNotMatch(one.stderr, /for the metrics comment/);
    assert.equal(recordOn(w.r).pullRequest, null);
  });

  it("is left as it was when a step with a pull request cannot read the journal", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    await pullRequestOf(w);
    const before = structuredClone(w.host.pulls[0]?.comments);
    assert.equal(before?.length, 1);
    const journal = join(w.r.work, ".winch-metrics", "journal.jsonl");
    const hook = join(w.r.origin, "hooks", "post-receive");
    writeFile(hook, `#!/bin/sh\nrm -f '${journal}' && mkdir '${journal}'\n`);
    chmodSync(hook, 0o755);
    const two = await w.run({
      artifact: "write",
      plan: completePlan("# Plan 2"),
    });
    rmSync(hook);
    assert.match(
      two.stderr,
      /^winch step: the journal could not be read for the metrics comment: /m,
    );
    assert.match(
      two.stderr,
      /^winch step: the metrics comment on \S+ is left as it was without the journal$/m,
    );
    assert.deepEqual(w.host.pulls[0]?.comments, before);
  });

  it("is left as it was when winch could not write the journal again", async () => {
    const w = world();
    assert.equal((await w.run({ artifact: "write" })).code, 0);
    await pullRequestOf(w);
    const before = structuredClone(w.host.pulls[0]?.comments);
    assert.equal(before?.length, 1);
    const metrics = join(w.r.work, ".winch-metrics");
    try {
      const two = await w.run({
        artifact: "write",
        plan: completePlan("# Plan 2"),
        chmod: { ".winch-metrics": 0o555 },
      });
      assert.match(two.stdout, /^Outcome: failed \(internal-error\)$/m);
      assert.match(
        two.stderr,
        /^winch step: the metrics comment on \S+ is left as it was without the journal$/m,
      );
    } finally {
      chmodSync(metrics, 0o755);
    }
    assert.deepEqual(w.host.pulls[0]?.comments, before);
  });
});

/** A setup a run can carry out phases with: checks, and limits for its loops. */
const RUN_SETUP = `${MAIN_SETUP}checks: ["test ! -e red.txt", "true"]\nlimits: { rounds: 3, fix-attempts: 2 }\n`;

/** A plan of two phases, admitted at once, each phase done at its first attempt. */
const TWO_PHASES: Record<string, Turn[]> = {
  plan: [{ phases: 2 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
};

interface RunWorld {
  r: Repos;
  tracker: ReturnType<typeof trackerWith>;
  host: MemoryHost;
}

function runWorld(files: Record<string, string> = {}): RunWorld {
  const r = makeRepos({ [SETUP_PATH]: RUN_SETUP, ...files });
  repos.push(r);
  return { r, tracker: trackerWith(), host: new MemoryHost() };
}

/**
 * `winch run` in process with the registered steps but review (`STEPS_BEFORE_REVIEW`) and winch's
 * own actions, unless a test hands others: the run ends at review.
 */
async function runOf(
  w: RunWorld,
  agent: RunAgent,
  options: {
    ref?: string;
    work?: string;
    actions?: Record<string, StationAction>;
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await run(
    ["run", options.ref ?? "1"],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    {
      cwd: options.work ?? w.r.work,
      env: envWith(agent.bin),
      tracker: () => w.tracker,
      host: () => w.host,
      steps: STEPS_BEFORE_REVIEW,
      actions: options.actions ?? ACTIONS,
    },
  );
  return { code, stdout, stderr };
}

/** The run's end once the pull request is there. */
const AT_REVIEW =
  /^winch run: the run of item 1 reached review \(round 1\), and this winch does not have the step review yet$/m;

/** The bodies of the stops on the item that name the action `pull-request`. */
function actionStops(w: RunWorld): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => String(comment.body))
    .filter(
      (body) =>
        body.startsWith("### Run stopped") &&
        /^- \*\*Reason:\*\* action-failed$/m.test(body),
    );
}

function openedEvents(w: RunWorld): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => String(comment.body))
    .filter((body) => body.startsWith("### Pull request opened"));
}

const PACKAGE = '{ "scripts": { "test": "node --test" } }\n';

describe("the pull request after the last phase (#44)", () => {
  it("opens no pull request before the last phase is done, and exactly one after it", async () => {
    const w = runWorld({ "package.json": PACKAGE });
    const agent = runAgent(scratch, TWO_PHASES);
    // Without the action, the run goes as far as it can: every step is done, and nothing of
    // them opened a pull request.
    const before = await runOf(w, agent, {
      actions: { take: ACTIONS.take as StationAction },
    });
    assert.equal(before.code, 1);
    assert.match(
      before.stderr,
      /^winch run: the run of item 1 reached pull-request, and this winch does not have its action pull-request yet$/m,
    );
    assert.deepEqual(
      agent.seen().map((seen) => seen.step),
      ["plan", "plan-review", "phase", "phase"],
    );
    assert.equal(w.host.pulls.length, 0);
    assert.deepEqual(w.tracker.links("1"), []);
    assert.equal(recordOn(w.r).phases.length, 2);

    const one = await runOf(w, agent);
    assert.equal(one.code, 1, one.stderr);
    assert.match(one.stderr, AT_REVIEW);
    assert.match(
      one.stdout,
      /^Run: opened the pull request https:\/\/host\.example\/acme\/widgets\/pull\/1 for item 1$/m,
    );
    assert.equal(w.host.pulls.length, 1);
    const [pull] = w.host.pulls;
    assert.equal(pull?.branch, BRANCH);
    assert.equal(pull?.base, "main");
    assert.equal(pull?.title, "Add a greeting");
    assert.deepEqual(w.tracker.links("1"), [{ url: pull?.url }]);
    assert.equal(openedEvents(w).length, 1);
    const record = recordOn(w.r);
    assert.deepEqual(record.pullRequest, {
      id: pull?.id,
      url: pull?.url,
      metricsComment: pull?.comments[0]?.id,
      openedEvent: w.tracker
        .comments("1")
        .find((comment) =>
          String(comment.body).startsWith("### Pull request opened"),
        )?.id,
      reviewComments: [],
    });
    // The record with the pull request is on origin, in the clone's branch tip.
    assert.equal(
      git(w.r.work, "rev-parse", BRANCH),
      git(w.r.origin, "rev-parse", BRANCH),
    );

    const two = await runOf(w, agent);
    assert.match(two.stderr, AT_REVIEW);
    assert.equal(w.host.pulls.length, 1);
    assert.equal(openedEvents(w).length, 1);
    assert.equal(w.tracker.links("1").length, 1);
    assert.equal(agent.seen().length, 4);
  });

  it("builds the body from the item's files: the end state, what to look at, what is not checked and the table of phases", async () => {
    const w = runWorld({
      "package.json": '{ "scripts": { "test": "true" } }\n',
      "test/old.test.ts": "export {};\n",
    });
    const agent = runAgent(scratch, {
      plan: [{ phases: 2, human: 2, product: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [
        {
          files: { "package.json": PACKAGE },
          conditions: [
            "### [C1] part 1 is there",
            "",
            "- Check: `npm test`, exit 0",
            "- Result: pass",
          ],
        },
        { remove: ["test/old.test.ts"], files: { "src/greeting.ts": "x\n" } },
      ],
    });
    // Phase 2 has a condition a person checks: the run stops after its commit, and the next
    // run opens the pull request.
    const stopped = await runOf(w, agent);
    assert.equal(stopped.code, 1);
    assert.match(stopped.stderr, /stopped at phase for item 1/);
    assert.equal(w.host.pulls.length, 0);
    // The default branch moves on after the item branch left it, with a change of its own to a
    // package.json: that change is not the item's, and "To look at" does not list it.
    const elsewhere = mkdtempSync(join(w.r.root, "main-moves-"));
    git(
      w.r.root,
      "clone",
      "--quiet",
      "--branch",
      "main",
      w.r.origin,
      elsewhere,
    );
    writeFile(join(elsewhere, "web", "package.json"), "{}\n");
    git(elsewhere, "add", "--all");
    git(elsewhere, "commit", "--quiet", "-m", "Add a web package on main");
    git(elsewhere, "push", "--quiet", "origin", "main");
    const one = await runOf(w, agent);
    assert.match(one.stderr, AT_REVIEW);
    const record = recordOn(w.r);
    const body = w.host.pulls[0]?.body ?? "";

    assert.match(body, /^### Add a greeting$/m);
    assert.match(body, /^- \*\*Phases:\*\* 2$/m);
    assert.match(body, /^#### End state\n\n- The item is done\.$/m);
    // The body does not copy the text of the phase files (answer A of #18).
    assert.doesNotMatch(body, /part 1 is there|test \\! -e red/);
    const look = sectionOf(body, "To look at");
    assert.match(
      look,
      /^- package\.json \(changed\)\\: its scripts and dependencies decide what the npm commands run$/m,
    );
    assert.match(look, /^- test\/old\.test\.ts \(deleted\)\\: a test$/m);
    assert.match(
      look,
      /^- Phase 2\\: part 2 reads well \(check\\: human\\: a person checks it/m,
    );
    assert.doesNotMatch(look, /greeting\.ts|phase-1\.txt|execution-record/);
    assert.doesNotMatch(look, /web\/package\.json/);
    // A condition no step checks is under "Not checked" alone, not for a person to look at.
    assert.doesNotMatch(look, /agent-product|shows on the page/);
    assert.match(
      sectionOf(body, "Not checked"),
      /^- Phase 1\\: part 1 shows on the page \(check\\: agent-product\\: no step looks at a running product yet\)$/m,
    );
    // The sections in the order of #18; the tracker adds the closing link after the last.
    assert.deepEqual(
      [...body.matchAll(/^#### (.*)$/gm)].map((match) => match[1]),
      ["End state", "To look at", "Not checked", "Phases"],
    );
    // `Phases` opens with winch's two lines, then a table with a row for each phase.
    const table = sectionOf(body, "Phases");
    assert.match(
      table,
      /^- winch ran the setup's checks after each phase and committed the phase only with every check green\.\n- See the listed files for the output of the checks and for how the agent shows each condition; winch does not check the agent's text\.\n/m,
    );
    assert.match(
      table,
      /\| Phase \| Commit \| Fix attempts \| File \|\n\| --- \| --- \| --- \| --- \|\n/,
    );
    for (const entry of record.phases) {
      assert.match(
        table,
        new RegExp(
          `^\\| ${entry.phase}\\\\: Part ${entry.phase} \\| ${entry.commit} \\| ${entry.fixAttempts} \\| ${ITEM_DIR.replaceAll(".", "\\.")}/phases/${entry.phase}\\.md \\|$`,
          "m",
        ),
      );
    }
  });

  it("writes the metrics comment when it opens the pull request, with every attempt of plan, plan-review and the phases", async () => {
    const w = runWorld();
    const agent = runAgent(scratch, {
      ...TWO_PHASES,
      // Phase 1's first attempt is red, so a fix attempt is counted too.
      phase: [{ red: true }, {}],
    });
    const one = await runOf(w, agent);
    assert.match(one.stderr, AT_REVIEW);
    assert.deepEqual(
      agent.seen().map((seen) => seen.step),
      ["plan", "plan-review", "phase", "phase", "phase"],
    );
    const comments = w.host.pulls[0]?.comments ?? [];
    assert.equal(comments.length, 1);
    const text = comments[0]?.body ?? "";
    assert.match(text, /^### Metrics for 1$/m);
    assert.match(text, /^- \*\*Attempts:\*\* 5$/m);
    assert.match(text, /^- \*\*Cost:\*\* <span>\$<\/span>0\.06$/m);
    assert.equal(text.match(/\| completed \|$/gm)?.length, 4);
    assert.equal(text.match(/\| failed\\: checks-failed \|$/gm)?.length, 1);
    assert.equal(recordOn(w.r).pullRequest?.metricsComment, comments[0]?.id);
    // The whole body of #18 for two phases, one with a fix attempt and one without.
    const body = w.host.pulls[0]?.body ?? "";
    assert.deepEqual(
      [...body.matchAll(/^#### (.*)$/gm)].map((match) => match[1]),
      ["End state", "To look at", "Not checked", "Phases"],
    );
    const [first, second] = recordOn(w.r).phases;
    assert.ok(first !== undefined && second !== undefined);
    assert.ok(
      sectionOf(body, "Phases").startsWith(
        [
          "",
          "- winch ran the setup's checks after each phase and committed the phase only with every check green.",
          "- See the listed files for the output of the checks and for how the agent shows each condition; winch does not check the agent's text.",
          "",
          "| Phase | Commit | Fix attempts | File |",
          "| --- | --- | --- | --- |",
          `| 1\\: Part 1 | ${first.commit} | 1 | ${ITEM_DIR}/phases/1.md |`,
          `| 2\\: Part 2 | ${second.commit} | 0 | ${ITEM_DIR}/phases/2.md |`,
        ].join("\n"),
      ),
      body,
    );
  });

  for (const [what, arm, opened] of [
    ["finding the pull request", (w: RunWorld) => w.host.fail("find"), false],
    ["opening the pull request", (w: RunWorld) => w.host.fail("open"), false],
    ["the link", (w: RunWorld) => w.tracker.fail("link"), true],
  ] as const) {
    it(`stops the run when ${what} fails, keeps no pull request in the record, and the next run ends with exactly one`, async () => {
      const w = runWorld();
      const agent = runAgent(scratch, TWO_PHASES);
      arm(w);
      const one = await runOf(w, agent);
      assert.equal(one.code, 1);
      assert.match(
        one.stderr,
        /^winch run: stopped at pull-request for item 1: winch's pull-request failed: /m,
      );
      assert.equal(actionStops(w).length, 1);
      assert.ok((await w.tracker.read("1")).signals.includes("needs-human"));
      assert.equal(recordOn(w.r).pullRequest, null);
      assert.equal(w.host.pulls.length, opened ? 1 : 0);
      // The run that opened it posted the event, whether or not the link was made.
      assert.equal(openedEvents(w).length, opened ? 1 : 0);

      const two = await runOf(w, agent);
      assert.match(two.stderr, AT_REVIEW);
      assert.equal(w.host.pulls.length, 1);
      assert.equal(w.tracker.links("1").length, 1);
      assert.equal(openedEvents(w).length, 1);
      const record = recordOn(w.r);
      assert.equal(record.pullRequest?.id, w.host.pulls[0]?.id);
      assert.equal(record.stopped, null);
      assert.equal(
        record.pullRequest?.openedEvent === null,
        opened,
        "a run that found the pull request does not know the event",
      );
      assert.ok(!(await w.tracker.read("1")).signals.includes("needs-human"));
    });
  }

  it("goes on when the opened event or the metrics comment cannot be written, and keeps no identifier for them", async () => {
    const w = runWorld();
    const agent = runAgent(scratch, TWO_PHASES);
    w.tracker.fail("event");
    w.host.fail("comment");
    const one = await runOf(w, agent);
    assert.match(one.stderr, AT_REVIEW);
    assert.match(
      one.stderr,
      /^winch run: the "pull request opened" event on item 1 was not posted: event failed on purpose$/m,
    );
    assert.match(
      one.stderr,
      /^winch run: the metrics comment on \S+ was not written: comment failed on purpose; the next step writes it$/m,
    );
    assert.deepEqual(actionStops(w), []);
    assert.equal(w.host.pulls.length, 1);
    const record = recordOn(w.r);
    assert.equal(record.pullRequest?.openedEvent, null);
    assert.equal(record.pullRequest?.metricsComment, null);
  });

  it("stops when the record's push fails and writes no comment; the next run in the clone pushes the record, writes one metrics comment and opens no other pull request", async () => {
    const w = runWorld();
    const agent = runAgent(scratch, TWO_PHASES);
    w.host = new (class extends MemoryHost {
      override async openPullRequest(
        request: Parameters<MemoryHost["openPullRequest"]>[0],
      ) {
        breakPush(w.r.work);
        return super.openPullRequest(request);
      }
    })();
    const one = await runOf(w, agent);
    assert.equal(one.code, 1);
    assert.match(
      one.stderr,
      /^winch run: stopped at pull-request for item 1: winch's pull-request failed: the pull request \S+ is opened and linked, and the record that holds it did not reach origin: cannot push /m,
    );
    assert.match(
      actionStops(w)[0] ?? "",
      /the next run in this clone finds \S+, links it again, commits and pushes the record with it, writes the comments and opens no other\./,
    );
    // Nothing was written that a run in another clone could write a second time.
    assert.equal(w.host.pulls[0]?.comments.length, 0);
    assert.equal(recordOn(w.r).pullRequest, null);
    assert.equal(recordIn(w.r.work).pullRequest, null);
    mendPush(w.r.work);
    const two = await runOf(w, agent);
    assert.match(two.stderr, AT_REVIEW);
    assert.equal(w.host.pulls.length, 1);
    assert.equal(w.tracker.links("1").length, 1);
    assert.equal(w.host.pulls[0]?.comments.length, 1);
    // What origin holds after the second run: the pull request and its comment.
    const record = recordOn(w.r);
    assert.equal(record.pullRequest?.id, w.host.pulls[0]?.id);
    assert.equal(
      record.pullRequest?.metricsComment,
      w.host.pulls[0]?.comments[0]?.id,
    );
    assert.equal(record.stopped, null);
  });

  it("writes the item's state comment with the pull request, through its stored identifier", async () => {
    const w = runWorld();
    const agent = runAgent(scratch, TWO_PHASES);
    const one = await runOf(w, agent);
    assert.match(one.stderr, AT_REVIEW);
    const states = w.tracker
      .comments("1")
      .map((comment) => comment.body as string)
      .filter((body) => body.startsWith("### winch state"));
    assert.equal(states.length, 1);
    const url = w.host.pulls[0]?.url ?? "";
    assert.match(states[0] ?? "", /^- \*\*Step:\*\* pull-request$/m);
    assert.ok(
      (states[0] ?? "").includes(
        `- **Pull request:** ${url.replace(":", "\\:")}\n`,
      ),
      states[0],
    );
    assert.equal(
      recordOn(w.r).stateComment,
      w.tracker
        .comments("1")
        .find((comment) =>
          (comment.body as string).startsWith("### winch state"),
        )?.id,
    );
  });

  it("stops when the record cannot be committed, keeps no pull request in the record, and the next run commits it without another pull request", async () => {
    const w = runWorld();
    const agent = runAgent(scratch, TWO_PHASES);
    const lock = join(w.r.work, ".git", "refs", "heads", `${BRANCH}.lock`);
    w.host = new (class extends MemoryHost {
      override async openPullRequest(
        request: Parameters<MemoryHost["openPullRequest"]>[0],
      ) {
        writeFile(lock, "");
        return super.openPullRequest(request);
      }
    })();
    const one = await runOf(w, agent);
    assert.equal(one.code, 1);
    assert.match(
      one.stderr,
      /^winch run: stopped at pull-request for item 1: winch's pull-request failed: the pull request \S+ is opened and linked, and the record that holds it could not be committed: /m,
    );
    const [stop] = actionStops(w);
    assert.match(
      stop ?? "",
      /the next run finds \S+, links it again, commits the record with it and opens no other\./,
    );
    assert.equal(recordIn(w.r.work).pullRequest, null);
    rmSync(lock);
    const two = await runOf(w, agent);
    assert.match(two.stderr, AT_REVIEW);
    assert.equal(w.host.pulls.length, 1);
    assert.equal(openedEvents(w).length, 1);
    assert.equal(w.tracker.links("1").length, 1);
    const record = recordOn(w.r);
    assert.equal(record.pullRequest?.id, w.host.pulls[0]?.id);
    // The second run found the pull request: it does not know the event the first one posted.
    assert.equal(record.pullRequest?.openedEvent, null);
    assert.equal(record.stopped, null);
    // The first run wrote no metrics comment before its commit failed, so there is one, and the
    // record on origin names it.
    assert.equal(w.host.pulls[0]?.comments.length, 1);
    assert.equal(
      record.pullRequest?.metricsComment,
      w.host.pulls[0]?.comments[0]?.id,
    );
  });

  it("keeps the body of a pull request a person opened from the item branch, links it and posts no opened event", async () => {
    const w = runWorld();
    const agent = runAgent(scratch, TWO_PHASES);
    const before = await runOf(w, agent, {
      actions: { take: ACTIONS.take as StationAction },
    });
    assert.equal(before.code, 1);
    const theirs = await w.host.openPullRequest({
      branch: BRANCH,
      base: "main",
      title: "Theirs",
      body: { title: "A person's own body", fields: [], sections: [] },
    });
    const one = await runOf(w, agent);
    assert.match(one.stderr, AT_REVIEW);
    assert.match(
      one.stderr,
      /^winch run: \S+ is already open from winch\/1-add-a-greeting; winch keeps its body as it is and links it to item 1$/m,
    );
    assert.equal(w.host.pulls.length, 1);
    assert.equal(w.host.pulls[0]?.body, "### A person's own body\n");
    assert.deepEqual(w.tracker.links("1"), [{ url: theirs.url }]);
    assert.deepEqual(openedEvents(w), []);
    assert.equal(recordOn(w.r).pullRequest?.openedEvent, null);
    assert.equal(w.host.pulls[0]?.comments.length, 1);
  });

  it("cuts the text from the item's files until the body fits the host's limit, and says where the whole text is", async () => {
    const w = runWorld({ "package.json": '{ "scripts": {} }\n' });
    w.host.bodyLimit = 6000;
    const long = Array.from(
      { length: 400 },
      (_, n) => `- line ${n} of what the agent wrote`,
    ).join("\n");
    const agent = runAgent(scratch, {
      ...TWO_PHASES,
      plan: [{ phases: 2, endState: long }],
      phase: [{ files: { "package.json": PACKAGE } }, {}],
    });
    const one = await runOf(w, agent);
    assert.match(one.stderr, AT_REVIEW);
    const body = w.host.pulls[0]?.body ?? "";
    assert.ok(Buffer.byteLength(body) <= 6000, String(Buffer.byteLength(body)));
    const endState = sectionOf(body, "End state");
    assert.match(endState, /line 0 of what the agent wrote/);
    assert.doesNotMatch(endState, /line 399 of/);
    assert.match(
      endState,
      /^- Cut here to fit the host's limit for a body; the whole text is in \.winch\/items\/1-add-a-greeting\/plan\.md on winch\/1-add-a-greeting\.$/m,
    );
    // What winch says of its own is never cut, nor what nothing needed to cut.
    assert.match(
      sectionOf(body, "Phases"),
      /^\| 1\\: Part 1 \| [0-9a-f]{40} \|/m,
    );
    assert.match(
      sectionOf(body, "To look at"),
      /^- package\.json \(changed\)/m,
    );
  });
});

/**
 * The text of the `#### <heading>` section of a rendered body, up to the next heading; `heading`
 * as the body holds it, escapes included.
 */
function sectionOf(body: string, heading: string): string {
  const start = body.indexOf(`\n#### ${heading}\n`);
  assert.ok(start !== -1, `no section ${heading} in:\n${body}`);
  const from = start + heading.length + 7;
  const end = body.indexOf("\n#### ", from);
  return body.slice(from, end === -1 ? undefined : end);
}
