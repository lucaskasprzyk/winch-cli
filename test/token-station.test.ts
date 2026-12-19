import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { TOKEN_END_VARIABLE } from "../src/github/token.ts";
import type { ExecutionRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { git, makeRepos, type Repos } from "./helpers/git-repo.ts";
import { type GitHubServer, gitHubServer } from "./helpers/github-server.ts";
import {
  type RunAgent,
  runAgent,
  STAND_IN_ACTIONS,
  STAND_IN_STEPS,
  type Turn,
} from "./helpers/run-agent.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import {
  BRANCH,
  DESCRIPTION,
  envWith,
  githubOrigin,
  ITEM_DIR,
  onOrigin,
  TITLE,
  winch,
} from "./helpers/step-run.ts";

// The end of the token reached in the middle of a station (#153): `winch run` in process against
// GitHub played by a server on 127.0.0.1, a clock the test moves, and a hanging agent or a slow
// check that only the watch of the token's end can stop. This file is not in `SLOW`, so
// `npm run check:phase` runs it.

const scratch = mkdtempSync(join(tmpdir(), "winch-token-station-"));
const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const RECORD = `${ITEM_DIR}/execution-record.json`;
const START = Date.parse("2026-12-14T08:00:00Z");
/** The end of the token: 60 minutes after the start. */
const END = new Date(START + 60 * 60_000).toISOString().replace(".000Z", "Z");
/** Four minutes left of the 60: fewer than the reserve of five. */
const SHORT = 56;

const SET_BY_ALICE = {
  event: "labeled",
  actor: { login: "alice" },
  created_at: "2026-12-01T10:00:00Z",
  label: { name: "winch:run" },
};
const BINDING = `reviewer: { weight: { ci: binding }, identity: "winch-reviewer[bot]" }
tracker: { allowed: [alice] }
`;
const ON_CI = {
  CI: "true",
  OPENROUTER_API_KEY: "an-invented-key-for-the-review",
};

interface World {
  r: Repos;
  github: GitHubServer;
}

async function world(checks = "test ! -e red.txt", setup = ""): Promise<World> {
  const r = makeRepos({
    [SETUP_PATH]: `${MAIN_SETUP}checks: [${JSON.stringify(checks)}]\nlimits: { rounds: 3, fix-attempts: 2 }\n${setup}`,
  });
  githubOrigin(r);
  const github = await gitHubServer({
    title: TITLE,
    body: DESCRIPTION,
    events: [SET_BY_ALICE],
    labels: ["winch:ready", "winch:run"],
  });
  github.headOf = (branch) =>
    git(r.origin, "rev-parse", `refs/heads/${branch}`);
  cleanups.push(r.cleanup, github.close);
  return { r, github };
}

const WHOLE: Record<string, Turn[]> = {
  plan: [{ phases: 2 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
  review: [{ verdict: "approve" }],
};

interface Start {
  turns: Record<string, Turn[]>;
  /** The minutes since `START`, read each time winch asks for the time. */
  minutes?: (agent: RunAgent) => number;
  /** False leaves `WINCH_TOKEN_EXPIRES_AT` out. */
  end?: boolean;
  env?: Record<string, string>;
}

function names(agent: RunAgent): string[] {
  return agent
    .seen()
    .map(({ step, phase }) => (phase === null ? step : `${step} ${phase}`));
}

async function start(w: World, options: Start) {
  const agent = runAgent(scratch, options.turns);
  const result = await winch(["run", "1"], {
    cwd: w.r.work,
    env: envWith(agent.bin, {
      GITHUB_TOKEN: "invented-token-of-the-start",
      GITHUB_API_URL: w.github.apiUrl,
      ...(options.end === false ? {} : { [TOKEN_END_VARIABLE]: END }),
      ...options.env,
    }),
    now: () => new Date(START + (options.minutes?.(agent) ?? 0) * 60_000),
    steps: STAND_IN_STEPS,
    actions: STAND_IN_ACTIONS,
  });
  return { ...result, steps: names(agent) };
}

/** Whether the agent was started for this step, as `names` writes it. */
function reached(agent: RunAgent, step: string): boolean {
  return names(agent).includes(step);
}

function record(w: World): ExecutionRecord {
  return JSON.parse(onOrigin(w.r, RECORD));
}

function tip(where: string): string {
  return git(where, "rev-parse", `refs/heads/${BRANCH}`);
}

function stopEvents(w: World): string[] {
  return w.github.comments
    .filter(({ issue }) => issue === 1)
    .map(({ body }) => body)
    .filter((body) => body.startsWith("### Run stopped"));
}

/** The stop of the token in the middle of `step`: the record, the one comment, the label. */
function assertStoppedIn(
  w: World,
  step: string,
  named: RegExp,
  label: boolean,
  events = 1,
): void {
  const stopped = record(w).stopped;
  assert.deepEqual([stopped?.reason, stopped?.step], ["token-end", step]);
  assert.equal(tip(w.r.origin), tip(w.r.work), "pushed with the record");
  const comments = stopEvents(w);
  assert.equal(comments.length, events);
  assert.match(comments.at(-1) ?? "", named);
  assert.match(comments.at(-1) ?? "", /unfinished change was not kept/);
  assert.equal(w.github.labels.has("winch:needs-human"), label);
}

describe("winch run: the token's end reached in the middle of a station (#153)", () => {
  it("stops a phase whose agent still runs, with exit 3 when this start finished a station", async () => {
    const w = await world();
    const result = await start(w, {
      turns: { ...WHOLE, phase: [{}, { hang: true }] },
      minutes: (agent) => (reached(agent, "phase 2") ? SHORT : 0),
    });
    assert.equal(result.code, 3, result.stderr);
    assert.deepEqual(result.steps, [
      "plan",
      "plan-review",
      "phase 1",
      "phase 2",
    ]);
    assertStoppedIn(w, "phase", /phase 2/, false);
    assert.notEqual(record(w).phases[0]?.commit ?? null, null);
  });

  it("stops it with exit 1 when this start finished no station", async () => {
    const w = await world();
    const turns = { ...WHOLE, phase: [{ hang: true }] };
    const minutes = (agent: RunAgent) =>
      reached(agent, "phase 1") ? SHORT : 0;
    // The first start finishes the plan and its review, then stops in phase 1.
    const first = await start(w, { turns, minutes });
    assert.equal(first.code, 3, first.stderr);
    // The second finishes nothing before it stops in the same phase.
    const second = await start(w, { turns, minutes });
    assert.equal(second.code, 1, second.stderr);
    assert.deepEqual(second.steps, ["phase 1"]);
    // Each start that stops writes its one comment: two in all.
    assertStoppedIn(w, "phase", /phase 1/, true, 2);
  });

  it("stops when the end is reached while winch's checks run after the agent", async () => {
    const marker = join(scratch, "checks-running");
    const w = await world(`touch ${marker} && sleep 60`);
    const result = await start(w, {
      turns: WHOLE,
      minutes: () => (existsSync(marker) ? SHORT : 0),
    });
    assert.equal(result.code, 3, result.stderr);
    assert.deepEqual(result.steps, ["plan", "plan-review", "phase 1"]);
    assertStoppedIn(w, "phase", /phase 1/, false);
  });

  it("stops in another station than phase, here the plan", async () => {
    const w = await world();
    const result = await start(w, {
      turns: { ...WHOLE, plan: [{ hang: true }] },
      minutes: (agent) => (reached(agent, "plan") ? SHORT : 0),
    });
    assert.equal(result.code, 3, result.stderr);
    assert.deepEqual(result.steps, ["plan"]);
    assertStoppedIn(w, "plan", /plan/, false);
  });

  it("commits nothing more when the reserve is reached in a fix that a published binding verdict asks for", async () => {
    const w = await world("test ! -e red.txt", BINDING);
    // The review asks for changes; on CI its verdict is published for the head it judged.
    const reviewed = await start(w, {
      turns: { ...WHOLE, review: [{ verdict: "request-changes" }] },
      env: ON_CI,
    });
    assert.equal(reviewed.code, 0, reviewed.stderr);
    const head = tip(w.r.origin);
    w.github.reviews.push({
      pull: 100,
      login: "winch-reviewer[bot]",
      commit: head,
      state: "CHANGES_REQUESTED",
    });
    const events = stopEvents(w).length;
    const result = await start(w, {
      turns: { ...WHOLE, fix: [{ hang: true }] },
      env: ON_CI,
      minutes: (agent) => (reached(agent, "fix") ? SHORT : 0),
    });
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(result.steps, ["fix"]);
    assert.match(result.stderr, /left as it is at fix, without a commit/);
    assert.equal(tip(w.r.origin), head, "origin keeps its head");
    assert.equal(tip(w.r.work), head, "the clone commits nothing either");
    assert.equal(stopEvents(w).length, events);
  });

  it("watches nothing without WINCH_TOKEN_EXPIRES_AT, however far the clock is", async () => {
    const w = await world("sleep 3");
    const result = await start(w, {
      turns: WHOLE,
      end: false,
      minutes: () => 600,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(stopEvents(w), []);
    assert.equal(record(w).stopped, null);
  });
});
