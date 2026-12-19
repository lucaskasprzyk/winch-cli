import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readAnswers, sha256Of } from "../src/answers.ts";
import { codeMoved } from "../src/binding.ts";
import { TOKEN_END_VARIABLE } from "../src/github/token.ts";
import { type Context, run } from "../src/main.ts";
import { RECORD_VERSION } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { STEPS } from "../src/steps.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RunAgent,
  runAgent,
  STAND_IN_ACTIONS,
  STAND_IN_STEPS,
  type Turn,
} from "./helpers/run-agent.ts";
import { allowing, MAIN_SETUP as SETUP } from "./helpers/setups.ts";
import {
  BRANCH,
  envWith,
  type FaultyTracker,
  ITEM_DIR,
  onOrigin,
  trackerWith,
} from "./helpers/step-run.ts";

// A description that changed after the take stops `winch run` before its next station (#163).

const MAIN_SETUP = `${SETUP}checks: ["true"]\n`;
const scratch = mkdtempSync(join(tmpdir(), "winch-description-change-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
});

const REQUIREMENTS = `${ITEM_DIR}/requirements.md`;
const RECORD = `${ITEM_DIR}/execution-record.json`;

const WHOLE_RUN: Record<string, Turn[]> = {
  plan: [{ phases: 2 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
  review: [{ verdict: "approve" }],
};

const EDITED = "### Done when\n\n1. `hello` prints a farewell.";

interface World {
  r: Repos;
  tracker: FaultyTracker;
  host: MemoryHost;
}

function world(allowed: readonly string[] = []): World {
  const r = makeRepos({
    [SETUP_PATH]: `${allowed.length === 0 ? MAIN_SETUP : allowing(MAIN_SETUP, allowed)}limits: { rounds: 3, fix-attempts: 2 }\n`,
  });
  repos.push(r);
  return { r, tracker: trackerWith(), host: new MemoryHost() };
}

async function runIn(
  w: World,
  agent: RunAgent,
  env: Record<string, string> = {},
  context: Partial<Context> = {},
  args = ["run", "1"],
) {
  let stdout = "";
  let stderr = "";
  const code = await run(
    args,
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    {
      cwd: w.r.work,
      env: envWith(agent.bin, env),
      tracker: () => w.tracker,
      host: () => w.host,
      steps: STAND_IN_STEPS,
      actions: STAND_IN_ACTIONS,
      ...context,
    },
  );
  return { code, stdout, stderr };
}

/** A run that takes the item and stops at plan, which is the item "taken" for these cases. */
async function taken(w: World): Promise<string> {
  const first = await runIn(
    w,
    runAgent(scratch, { ...WHOLE_RUN, plan: [{ exit: 1 }] }),
  );
  assert.equal(first.code, 1, first.stderr);
  return readFileSync(join(w.r.work, REQUIREMENTS), "utf8");
}

/** The id of the blob that origin's item branch holds at the path: the same id, the same bytes. */
function blobOnOrigin(w: World, path: string): string {
  return git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}:${path}`);
}

function stops(w: World): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => String(comment.body))
    .filter((body) => body.includes("description-changed"));
}

describe("winch run: a description changed after the take (#163)", () => {
  it("stops before the next step, commits and pushes the stop, sets needs-human, and quotes an added and a removed line", async () => {
    const w = world();
    const requirements = await taken(w);
    const blob = blobOnOrigin(w, REQUIREMENTS);
    w.tracker.editDescription("1", EDITED);
    const agent = runAgent(scratch, WHOLE_RUN);
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(agent.seen(), [], "no step is started");
    assert.match(
      result.stderr,
      /stopped at plan for item 1: the description of item 1 changed/,
    );
    const comments = stops(w);
    assert.equal(comments.length, 1);
    assert.match(
      comments[0] ?? "",
      /Added lines\\?: "1\. \\?`hello\\?` prints a farewell\."/,
    );
    assert.match(
      comments[0] ?? "",
      /Removed lines\\?: "1\. \\?`hello\\?` prints a greeting\."/,
    );
    assert.match(comments[0] ?? "", /\/winch answer/);
    assert.equal(
      (await w.tracker.read("1")).signals.includes("needs-human"),
      true,
    );
    const record = JSON.parse(onOrigin(w.r, RECORD));
    assert.deepEqual(record.stopped, {
      reason: "description-changed",
      step: "plan",
      round: null,
    });
    // Committed and pushed: origin's branch is the clone's HEAD.
    assert.equal(
      git(w.r.work, "rev-parse", "HEAD"),
      git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}`),
    );
    // C4: the version src/record.ts writes, and the taken requirements.md byte for byte.
    assert.equal(record.version, RECORD_VERSION);
    assert.equal(blobOnOrigin(w, REQUIREMENTS), blob);
    assert.equal(
      readFileSync(join(w.r.work, REQUIREMENTS), "utf8"),
      requirements,
    );
  });

  it("stops again while the text stays changed, and still writes nothing to requirements.md", async () => {
    const w = world();
    await taken(w);
    const blob = blobOnOrigin(w, REQUIREMENTS);
    w.tracker.editDescription("1", EDITED);
    await runIn(w, runAgent(scratch, WHOLE_RUN));
    const agent = runAgent(scratch, WHOLE_RUN);
    const again = await runIn(w, agent);
    assert.equal(again.code, 1);
    assert.deepEqual(agent.seen(), []);
    assert.equal(blobOnOrigin(w, REQUIREMENTS), blob);
  });

  it("starts the step as before when the description is unchanged", async () => {
    const w = world();
    await taken(w);
    const agent = runAgent(scratch, WHOLE_RUN);
    const result = await runIn(w, agent);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(agent.seen()[0]?.step, "plan");
    assert.equal(stops(w).length, 0);
    assert.equal(JSON.parse(onOrigin(w.r, RECORD)).version, RECORD_VERSION);
  });
});

// The one answer to this stop: `keep`, by someone on tracker.allowed, written after the edit.
const EDIT_AT = "2026-12-02T10:00:00Z";
const ANSWERED_AT = "2026-12-02T10:05:00Z";
const ANSWERS = `${ITEM_DIR}/answers.md`;
const PLAN_FAILS: Record<string, Turn[]> = {
  ...WHOLE_RUN,
  plan: [{ exit: 1 }],
};

/** The taken item, its description edited, and the run that stopped on it. */
async function stopped(w: World): Promise<string> {
  const requirements = await taken(w);
  w.tracker.editDescription("1", EDITED, EDIT_AT);
  const result = await runIn(w, runAgent(scratch, WHOLE_RUN));
  assert.equal(result.code, 1, result.stderr);
  assert.equal(stops(w).length, 1);
  return requirements;
}

function say(w: World, text: string, actor = "alice", at = ANSWERED_AT) {
  return w.tracker.addComment("1", text, actor, at);
}

function answered(w: World): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => String(comment.body))
    .filter((body) => body.startsWith("### Answer"));
}

function answersOnOrigin(w: World): string | null {
  const listed = git(w.r.origin, "ls-tree", `refs/heads/${BRANCH}`, ANSWERS);
  return listed.trim() === "" ? null : onOrigin(w.r, ANSWERS);
}

function entries(text: string | null): number {
  return (text ?? "").match(/^## Answer /gm)?.length ?? 0;
}

describe("winch run: /winch answer keep after a changed description (#163)", () => {
  it("takes a keep by someone listed, once, and goes on to the step without asking", async () => {
    const w = world(["alice"]);
    const requirements = await stopped(w);
    const blob = blobOnOrigin(w, REQUIREMENTS);
    const now = (await w.tracker.read("1")).description;
    say(w, "/winch answer  KeEp \n");
    const agent = runAgent(scratch, PLAN_FAILS);
    const result = await runIn(w, agent);
    assert.equal(agent.seen()[0]?.step, "plan", result.stderr);
    assert.equal(stops(w).length, 1, "no new stop");
    const text = answersOnOrigin(w) ?? "";
    assert.equal(entries(text), 1);
    assert.match(text, /- Asked in: description\n/);
    assert.ok(text.includes(`- SHA-256: ${sha256Of(Buffer.from(now))}\n`));
    assert.doesNotMatch(text, /farewell/, "no line of the new description");
    const events = answered(w);
    assert.equal(events.length, 1);
    assert.match(events[0] ?? "", /requirements as taken/);
    // C4: the record's version, and requirements.md byte for byte.
    assert.equal(JSON.parse(onOrigin(w.r, RECORD)).version, RECORD_VERSION);
    assert.equal(blobOnOrigin(w, REQUIREMENTS), blob);
    assert.equal(
      readFileSync(join(w.r.work, REQUIREMENTS), "utf8"),
      requirements,
    );
    // A later run asks nothing again for that text, and takes nothing twice.
    say(w, "/winch answer keep", "alice", "2026-12-02T10:06:00Z");
    const later = runAgent(scratch, PLAN_FAILS);
    await runIn(w, later);
    assert.equal(later.seen()[0]?.step, "plan");
    assert.equal(stops(w).length, 1);
    assert.equal(answered(w).length, 1);
    assert.equal(entries(answersOnOrigin(w)), 1);
  });

  it("stops again at a later edit", async () => {
    const w = world(["alice"]);
    await stopped(w);
    say(w, "/winch answer keep");
    await runIn(w, runAgent(scratch, PLAN_FAILS));
    w.tracker.editDescription(
      "1",
      "### Done when\n\n1. `hello` prints a salute.",
      "2026-12-02T11:00:00Z",
    );
    const agent = runAgent(scratch, WHOLE_RUN);
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(agent.seen(), []);
    assert.equal(stops(w).length, 2);
  });

  it("does not take another text, or a keep by someone not listed, and counts both", async () => {
    const w = world(["alice"]);
    await stopped(w);
    const blob = blobOnOrigin(w, REQUIREMENTS);
    say(w, "/winch answer use the new text");
    w.tracker.addComment("1", "/winch answer keep", "mallory", ANSWERED_AT);
    const agent = runAgent(scratch, WHOLE_RUN);
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(agent.seen(), []);
    assert.match(result.stderr, /this question takes only `keep`/);
    assert.match(result.stderr, /by someone tracker\.allowed/);
    assert.equal(answersOnOrigin(w), null);
    assert.equal(answered(w).length, 0);
    assert.equal(stops(w).length, 2);
    assert.match(stops(w)[1] ?? "", /Not taken as an answer/);
    assert.equal(blobOnOrigin(w, REQUIREMENTS), blob);
  });
});

// A file's question and the description's at once. The committer date is the machine's clock, so
// the times of the questions, the edit and the comments stand in one order.
const FILE_EDIT_AT = "2026-12-01T13:10:00Z";
const at = (minute: number) =>
  `2026-12-01T13:${String(minute).padStart(2, "0")}:00Z`;
const DONE: Record<string, Turn[]> = {
  ...WHOLE_RUN,
  // Each new agent counts its attempts anew, so the plan needs a text of its own to not be stale.
  plan: [{ phases: 1, endState: "Written with what was decided." }],
};
const ASKS = {
  "plan.md": {
    turns: { ...DONE, plan: [{ phases: 1, questions: ["30 or 90 days?"] }] },
    reason: "open-question",
  },
  "phases/1.md": {
    turns: {
      ...DONE,
      plan: [{ phases: 1 }],
      phase: [{ stop: "30 or 90 days?" }],
    },
    reason: "phase-stop",
  },
};
type Asker = keyof typeof ASKS;

/** A run whose machine's clock shows this minute. The registered `phase` reads its `## Stop`. */
function runAt(w: World, agent: RunAgent, minute: number) {
  return runIn(
    w,
    agent,
    { GIT_COMMITTER_DATE: at(minute) },
    { steps: { ...STAND_IN_STEPS, phase: STEPS.phase as never } },
  );
}

function stoppedFor(w: World): string | undefined {
  return JSON.parse(onOrigin(w.r, RECORD)).stopped?.reason;
}

/** What each entry of `answers.md` on origin answers, and with which text. */
function takenOn(w: World): string[] {
  const text = answersOnOrigin(w);
  if (text === null) return [];
  // `git()` trims what it returns, and winch reads only the exact bytes.
  const answers = readAnswers(Buffer.from(`${text}\n`));
  assert.ok(answers !== null, text);
  return answers.map((answer) => `${answer.file}: ${answer.text}`);
}

/** The item stopped at the question of `file`, its description edited since. */
async function asking(file: Asker): Promise<World> {
  const w = world(["alice"]);
  await runAt(w, runAgent(scratch, ASKS[file].turns), 0);
  assert.equal(stoppedFor(w), ASKS[file].reason);
  w.tracker.editDescription("1", EDITED, FILE_EDIT_AT);
  return w;
}

/** The run went past both stops to its end: both answers are taken, the `keep` once. */
function assertPastBoth(
  w: World,
  result: { code: number; stderr: string },
  entriesOf: string[],
) {
  assert.deepEqual(takenOn(w), entriesOf);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(stoppedFor(w), undefined);
  const events = answered(w);
  assert.equal(
    events.filter((body) => /requirements as taken/.test(body)).length,
    1,
  );
  assert.equal(events.length, entriesOf.length);
}

describe("winch run: a file's question and a changed description at once (#163)", () => {
  for (const file of ["plan.md", "phases/1.md"] as const) {
    it(`${file}: the file's answer first, then keep`, async () => {
      const w = await asking(file);
      say(w, "/winch answer 90 days", "alice", at(15));
      const first = await runAt(w, runAgent(scratch, DONE), 16);
      assert.equal(first.code, 1);
      assert.deepEqual(takenOn(w), [`${file}: 90 days`]);
      assert.equal(stoppedFor(w), "description-changed");
      say(w, "/winch answer keep", "alice", at(20));
      const agent = runAgent(scratch, DONE);
      const result = await runAt(w, agent, 21);
      assert.equal(agent.seen()[0]?.step, "plan");
      assertPastBoth(w, result, [`${file}: 90 days`, "description: keep"]);
    });

    it(`${file}: both before one run, in either order`, async () => {
      for (const texts of [
        ["90 days", "keep"],
        ["keep", "90 days"],
      ]) {
        const w = await asking(file);
        texts.forEach((text, i) => {
          say(w, `/winch answer ${text}`, "alice", at(15 + i));
        });
        const agent = runAgent(scratch, DONE);
        const result = await runAt(w, agent, 20);
        assert.equal(agent.seen()[0]?.step, "plan");
        assert.equal(stops(w).length, 0);
        assert.doesNotMatch(result.stderr, /not taken as an answer/);
        assertPastBoth(w, result, [`${file}: 90 days`, "description: keep"]);
      }
    });

    it(`${file}: a keep from before the edit answers the file, and the description still stops the run`, async () => {
      const w = await asking(file);
      say(w, "/winch answer keep", "alice", at(5));
      const agent = runAgent(scratch, DONE);
      const result = await runAt(w, agent, 16);
      assert.equal(result.code, 1);
      assert.deepEqual(agent.seen(), []);
      assert.deepEqual(takenOn(w), [`${file}: keep`]);
      assert.equal(stoppedFor(w), "description-changed");
    });

    it(`${file}: another text after the file's answer is counted, not added to its answers`, async () => {
      const w = await asking(file);
      say(w, "/winch answer 90 days", "alice", at(15));
      await runAt(w, runAgent(scratch, DONE), 16);
      say(w, "/winch answer use the new text", "alice", at(20));
      const agent = runAgent(scratch, DONE);
      const result = await runAt(w, agent, 21);
      assert.equal(result.code, 1);
      assert.deepEqual(agent.seen(), []);
      assert.deepEqual(takenOn(w), [`${file}: 90 days`]);
      assert.equal(stoppedFor(w), "description-changed");
      assert.match(
        result.stderr,
        /description of item 1: 1 comment [^\n]*this question takes only `keep`/,
      );
      assert.match(stops(w).at(-1) ?? "", /this question takes only/);
    });
  }

  it("plan.md: keep first stops at the open question, which says that the keep is held; then the file's answer goes past both", async () => {
    const w = await asking("plan.md");
    say(w, "/winch answer keep", "alice", at(15));
    const agent = runAgent(scratch, DONE);
    const first = await runAt(w, agent, 16);
    assert.equal(first.code, 1);
    assert.deepEqual(agent.seen(), []);
    assert.equal(stoppedFor(w), "open-question");
    assert.equal(answersOnOrigin(w), null, "answers.md gets no entry");
    assert.equal(answered(w).length, 0);
    const held =
      /1 comment with [^\n]*held for the question about the changed description[^\n]*in other words/;
    assert.match(first.stderr, held);
    const stop = w.tracker
      .comments("1")
      .map((comment) => String(comment.body))
      .filter((body) => body.includes("open-question"));
    assert.equal(stop.length, 2);
    assert.match(stop[1] ?? "", held);
    say(w, "/winch answer 90 days", "alice", at(20));
    const result = await runAt(w, runAgent(scratch, DONE), 21);
    assertPastBoth(w, result, ["plan.md: 90 days", "description: keep"]);
  });

  it("phases/1.md: keep first lets the phase be attempted again; then the file's answer goes past both", async () => {
    const w = await asking("phases/1.md");
    say(w, "/winch answer keep", "alice", at(15));
    const agent = runAgent(scratch, ASKS["phases/1.md"].turns);
    await runAt(w, agent, 16);
    assert.deepEqual(
      agent.seen().map((seen) => seen.step),
      ["phase"],
    );
    assert.equal(stoppedFor(w), "phase-stop");
    assert.deepEqual(takenOn(w), ["description: keep"]);
    say(w, "/winch answer 90 days", "alice", at(20));
    const result = await runAt(w, runAgent(scratch, DONE), 21);
    assertPastBoth(w, result, ["description: keep", "phases/1.md: 90 days"]);
  });
});

const REVIEWER = "winch-reviewer[bot]";
const CI = {
  CI: "true",
  GITHUB_ACTIONS: "true",
  GH_TOKEN: "x-reviewer-token",
  OPENROUTER_API_KEY: "x-openrouter-key",
};
const reviewText = (verdict: string, findings: string) =>
  `# Review: Add a greeting\n\nVerdict: ${verdict}\n\n## Ran\n\n- required check \`check\` → ok\n\n## Findings\n\n${findings}\n`;
const REQUEST = reviewText(
  "request-changes",
  "### F1. critical — Off by one — status: open\n\nWhere: src/app.ts:1\nWhat: what\nEvidence: the check\nFix: fix",
);

const tipOnOrigin = (w: World) =>
  git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}`);

/** The item with a binding review of this text published on its pull request. */
async function published(review: string) {
  const r = makeRepos({
    [SETUP_PATH]: `${allowing(MAIN_SETUP, ["alice"])}limits: { rounds: 3, fix-attempts: 2 }\nreviewer:\n  identity: "${REVIEWER}"\n  weight: { ci: binding }\n`,
  });
  repos.push(r);
  const host = new MemoryHost(REVIEWER);
  const w: World = { r, tracker: trackerWith(), host };
  // The pull request shows each push at once.
  host.headOf = () => tipOnOrigin(w);
  const state = host.pullRequestState.bind(host);
  host.pullRequestState = async (id) => {
    host.push(id, tipOnOrigin(w));
    return state(id);
  };
  const agent = runAgent(scratch, {
    ...DONE,
    review: [{ review }],
    fix: [{ exit: 1 }],
  });
  const context = { steps: STEPS, actions: undefined };
  const go = () => runIn(w, agent, CI, context);
  const publish = async () => {
    const result = await runIn(w, agent, CI, context, [
      "publish-review",
      "1",
      `${ITEM_DIR}/review.md`,
    ]);
    assert.equal(result.code, 0, result.stderr);
  };
  const first = await go();
  assert.equal(first.code, 0, first.stderr);
  await publish();
  return { w, agent, go, publish };
}

describe("winch run: where a keep is taken (#163)", () => {
  it("goes on to the fix after a request for changes, without one more review round", async () => {
    const { w, agent, go, publish } = await published(REQUEST);
    w.tracker.editDescription("1", EDITED, EDIT_AT);
    say(w, "/winch answer keep");
    const before = agent.seen().length;
    const keep = await go();
    // The keep's commit moved the head: the same verdict is to be published on it again.
    assert.equal(keep.code, 5, keep.stderr);
    assert.deepEqual(takenOn(w), ["description: keep"]);
    assert.equal(answered(w).length, 1);
    await publish();
    await go();
    const steps = agent.seen().slice(before);
    assert.equal(steps[0]?.step, "fix");
    assert.ok(steps.every((seen) => seen.step === "fix"));
    const record = JSON.parse(onOrigin(w.r, RECORD));
    assert.equal(record.rounds.codeReview.length, 1);
  });

  /** The stop for the changed description moved the head off the published request for changes. */
  async function stoppedAtFix() {
    const item = await published(REQUEST);
    item.w.tracker.editDescription("1", EDITED, EDIT_AT);
    const stop = await item.go();
    assert.equal(stop.code, 1, stop.stderr);
    assert.equal(stoppedFor(item.w), "description-changed");
    return { ...item, before: item.agent.seen().length };
  }

  it("takes the keep in the wait for the verdict to be published again, so one publishing leads to the fix", async () => {
    const { w, agent, go, publish, before } = await stoppedAtFix();
    const stopTip = tipOnOrigin(w);
    say(w, "/winch answer keep");
    const keep = await go();
    assert.equal(keep.code, 5, keep.stderr);
    assert.deepEqual(takenOn(w), ["description: keep"]);
    assert.equal(answered(w).length, 1);
    const tip = tipOnOrigin(w);
    assert.notEqual(tip, stopTip);
    await publish();
    const id = JSON.parse(onOrigin(w.r, RECORD)).pullRequest.id;
    const verdict = await w.host.verdictFor(id, tip, REVIEWER);
    assert.equal(verdict?.verdict, "request-changes");
    const next = await go();
    assert.notEqual(next.code, 5, next.stdout);
    const steps = agent.seen().slice(before);
    assert.deepEqual([steps[0]?.step, steps[0]?.round], ["fix", "1"]);
    assert.ok(steps.every((seen) => seen.step === "fix"));
    assert.equal(answered(w).length, 1);
    assert.deepEqual(takenOn(w), ["description: keep"]);
    assert.equal(JSON.parse(onOrigin(w.r, RECORD)).rounds.codeReview.length, 1);
  });

  it("ends with exit 1, not 5, when origin refuses the push of the keep in that wait", async () => {
    const { w, agent, go, before } = await stoppedAtFix();
    const tip = tipOnOrigin(w);
    say(w, "/winch answer keep");
    const hook = join(w.r.origin, "hooks", "pre-receive");
    writeFile(hook, "#!/bin/sh\necho refused on purpose >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const result = await go();
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /in this clone only, and nothing was started/);
    assert.equal(tipOnOrigin(w), tip);
    assert.equal(agent.seen().length, before);
  });

  it("exits 5 and commits nothing in that wait without a keep", async () => {
    const { w, agent, go, before } = await stoppedAtFix();
    const tip = tipOnOrigin(w);
    const result = await go();
    assert.equal(result.code, 5, result.stderr);
    assert.equal(tipOnOrigin(w), tip);
    assert.equal(git(w.r.work, "rev-parse", "HEAD"), tip);
    assert.equal(answersOnOrigin(w), null);
    assert.equal(agent.seen().length, before);
  });

  it("ends as done after an approve: the tip stays, and no answer is taken", async () => {
    const { w, agent, go } = await published(reviewText("approve", "none"));
    // Uncommitted after an approve; the next job starts in a clone without it.
    renameSync(
      join(w.r.work, ITEM_DIR, "review.md"),
      join(w.r.root, "approved-review.md"),
    );
    w.tracker.editDescription("1", EDITED, EDIT_AT);
    say(w, "/winch answer keep");
    const tip = tipOnOrigin(w);
    const before = agent.seen().length;
    const result = await go();
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /is done/);
    assert.equal(tipOnOrigin(w), tip);
    assert.equal(git(w.r.work, "rev-parse", "HEAD"), tip);
    assert.equal(agent.seen().length, before);
    assert.equal(answered(w).length, 0);
    assert.equal(stops(w).length, 0);
  });

  it("counts answers.md in the item folder as winch's own after request-changes only, and only at that path (codeMoved)", () => {
    const r = makeRepos({ "src/app.ts": "x\n" });
    repos.push(r);
    const commitFile = (path: string) => {
      writeFile(join(r.work, path), "x\n");
      git(r.work, "add", path);
      git(r.work, "commit", "--quiet", "-m", path);
      return git(r.work, "rev-parse", "HEAD");
    };
    const moved = (
      commit: string,
      verdict: "approve" | "request-changes",
      head: string,
    ) => codeMoved(r.work, { commit, verdict }, head, ITEM_DIR, {});
    const judged = git(r.work, "rev-parse", "HEAD");
    const kept = commitFile(ANSWERS);
    assert.equal(moved(judged, "request-changes", kept), null);
    assert.match(
      moved(judged, "approve", kept) ?? "",
      /an approve counts only for the commit it judged/,
    );
    const nested = commitFile(`${ITEM_DIR}/phases/answers.md`);
    assert.match(
      moved(kept, "request-changes", nested) ?? "",
      /phases\/answers\.md/,
    );
  });

  it("pushes a keep committed in this clone before the station starts, when its push failed", async () => {
    const w = world(["alice"]);
    await stopped(w);
    say(w, "/winch answer keep");
    const tip = tipOnOrigin(w);
    const hook = join(w.r.origin, "hooks", "pre-receive");
    writeFile(hook, "#!/bin/sh\necho refused on purpose >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const agent = runAgent(scratch, PLAN_FAILS);
    const refused = await runIn(w, agent);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /in this clone only, and nothing was started/);
    assert.deepEqual(agent.seen(), []);
    assert.equal(tipOnOrigin(w), tip);
    const committed = git(w.r.work, "rev-parse", "HEAD");
    assert.notEqual(committed, tip);
    // While origin still refuses, the next run ends before the station.
    const again = await runIn(w, agent);
    assert.equal(again.code, 1);
    assert.deepEqual(agent.seen(), []);
    writeFile(hook, "#!/bin/sh\nexit 0\n");
    await runIn(w, agent);
    assert.equal(agent.seen()[0]?.step, "plan");
    assert.equal(
      git(w.r.origin, "merge-base", committed, `refs/heads/${BRANCH}`),
      committed,
    );
    assert.deepEqual(takenOn(w), ["description: keep"]);
    assert.equal(answered(w).length, 1);
  });

  it("stops for the description, not for the token, when the token is short too", async () => {
    const w = world(["alice"]);
    await taken(w);
    w.tracker.editDescription("1", EDITED, EDIT_AT);
    const agent = runAgent(scratch, WHOLE_RUN);
    const now = new Date("2026-12-14T08:00:00Z");
    const result = await runIn(
      w,
      agent,
      { [TOKEN_END_VARIABLE]: "2026-12-14T08:30:00Z" },
      { now: () => now },
    );
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(agent.seen(), []);
    assert.equal(stoppedFor(w), "description-changed");
  });

  it("does not take a keep written before the edit, and says so with the tracker's time of the edit", async () => {
    const w = world(["alice"]);
    await taken(w);
    say(w, "/winch answer keep", "alice", "2026-12-02T09:59:59Z");
    w.tracker.editDescription("1", EDITED, EDIT_AT);
    const agent = runAgent(scratch, WHOLE_RUN);
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(agent.seen(), []);
    assert.equal(answersOnOrigin(w), null);
    assert.equal(stoppedFor(w), "description-changed");
    assert.match(
      result.stderr,
      /1 comment with \/winch answer written before the last edit of the description, at 2026-12-02T10:00:00\S* by the tracker's clock/,
    );
    assert.doesNotMatch(result.stderr, /clock of the machine/);
  });

  it("asks anew when a kept text comes back after another edit", async () => {
    const w = world(["alice"]);
    await stopped(w);
    say(w, "/winch answer keep");
    await runIn(w, runAgent(scratch, PLAN_FAILS));
    assert.deepEqual(takenOn(w), ["description: keep"]);
    w.tracker.editDescription("1", "Another text.", "2026-12-02T11:00:00Z");
    w.tracker.editDescription("1", EDITED, "2026-12-02T11:01:00Z");
    const agent = runAgent(scratch, WHOLE_RUN);
    const result = await runIn(w, agent);
    assert.equal(result.code, 1);
    assert.deepEqual(agent.seen(), []);
    assert.equal(stops(w).length, 2);
    assert.deepEqual(takenOn(w), ["description: keep"]);
  });
});

describe("the events of a take that removes ready (#163)", () => {
  for (const [why, description] of [
    ["an edit after ready", EDITED],
    ["a missing field", "No criteria."],
  ] as const) {
    it(`${why}: say that winch removes the signal, and what to do when it is still set`, async () => {
      const w = world();
      w.tracker.editDescription("1", description, EDIT_AT);
      w.tracker.clearSignal = async () => {
        throw new Error("clear unavailable");
      };
      const result = await runIn(w, runAgent(scratch, WHOLE_RUN));
      assert.equal(result.code, 1);
      assert.ok((await w.tracker.read("1")).signals.includes("ready"));
      const [event, ...more] = w.tracker
        .comments("1")
        .map((comment) => String(comment.body));
      assert.deepEqual(more, []);
      assert.match(event ?? "", /winch removes the ready signal/);
      assert.doesNotMatch(event ?? "", /winch removed/);
      assert.match(event ?? "", /still set[^\n]*remove it first, then set it/);
    });
  }
});
