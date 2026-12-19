import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { FetchLike } from "../src/github/client.ts";
import {
  TOKEN_END_VARIABLE,
  TokenWatch,
  tokenEnd,
} from "../src/github/token.ts";
import type { ExecutionRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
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
  cloneBranch,
  DESCRIPTION,
  envWith,
  githubOrigin,
  ITEM_DIR,
  onOrigin,
  TITLE,
  winch,
} from "./helpers/step-run.ts";

// A run that outlives its GitHub token (#94): `winch run` in process with winch's own GitHub
// adapters against GitHub played by a server on 127.0.0.1, a clock the test sets, and tokens that
// are invented.

const scratch = mkdtempSync(join(tmpdir(), "winch-token-"));
const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const RECORD = `${ITEM_DIR}/execution-record.json`;
const FIRST = "invented-token-of-the-first-start";
const SECOND = "invented-token-of-the-second-start";
const START = Date.parse("2026-12-14T08:00:00Z");

/** The time `minutes` after the start of the first run, as the variable holds it. */
function time(minutes: number): string {
  return new Date(START + minutes * 60_000).toISOString().replace(".000Z", "Z");
}

interface World {
  r: Repos;
  github: GitHubServer;
}

/** The run signal set by somebody `tracker.allowed` lists, for a start on CI. */
const SET_BY_ALICE = {
  event: "labeled",
  actor: { login: "alice" },
  created_at: "2026-12-01T10:00:00Z",
  label: { name: "winch:run" },
};

/** A setup whose review counts on CI only as a native review of the pull request. */
const BINDING = `reviewer: { weight: { ci: binding }, identity: "winch-reviewer[bot]" }
tracker: { allowed: [alice] }
`;
const ON_CI = {
  CI: "true",
  OPENROUTER_API_KEY: "an-invented-key-for-the-review",
};

async function world(setup = ""): Promise<World> {
  const r = makeRepos({
    [SETUP_PATH]: `${MAIN_SETUP}checks: ["test ! -e red.txt"]\nlimits: { rounds: 3, fix-attempts: 2 }\n${setup}`,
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

interface Start {
  turns?: Record<string, Turn[]>;
  token?: string;
  /** The end given beside the token; none by default. */
  end?: string;
  /** The minutes since `START`, read each time winch asks for the time. */
  minutes?: (agent: RunAgent) => number;
  /** Called with the agent once it exists, to arm the server or origin. */
  arm?: (agent: RunAgent) => void;
  work?: string;
  env?: Record<string, string>;
  fetch?: FetchLike;
  steps?: typeof STAND_IN_STEPS;
  /** What follows `winch run 1` on the command line. */
  args?: string[];
}

const WHOLE: Record<string, Turn[]> = {
  plan: [{ phases: 2 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
  review: [{ verdict: "approve" }],
};

async function start(w: World, options: Start = {}) {
  const agent = runAgent(scratch, options.turns ?? WHOLE);
  options.arm?.(agent);
  const result = await winch(["run", "1", ...(options.args ?? [])], {
    cwd: options.work ?? w.r.work,
    env: envWith(agent.bin, {
      GITHUB_TOKEN: options.token ?? FIRST,
      GITHUB_API_URL: w.github.apiUrl,
      ...(options.end === undefined
        ? {}
        : { [TOKEN_END_VARIABLE]: options.end }),
      ...options.env,
    }),
    now: () => new Date(START + (options.minutes?.(agent) ?? 0) * 60_000),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    steps: options.steps ?? STAND_IN_STEPS,
    actions: STAND_IN_ACTIONS,
  });
  return { ...result, steps: starts(agent) };
}

function starts(agent: RunAgent): string[] {
  return agent
    .seen()
    .map(({ step, phase }) => (phase === null ? step : `${step} ${phase}`));
}

/** Whether the agent was started for this step, as `starts` names it. */
function reached(agent: RunAgent, step: string): boolean {
  return starts(agent).includes(step);
}

function record(w: World): ExecutionRecord {
  return JSON.parse(onOrigin(w.r, RECORD));
}

function tips(w: World): { origin: string; clone: string } {
  return {
    origin: git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}`),
    clone: git(w.r.work, "rev-parse", `refs/heads/${BRANCH}`),
  };
}

function bodies(w: World, heading: string): string[] {
  return w.github.comments
    .filter(({ issue }) => issue === 1)
    .map(({ body }) => body)
    .filter((body) => body.startsWith(`### ${heading}`));
}
const stateComments = (w: World) => bodies(w, "winch state of item 1");
const stopEvents = (w: World) => bodies(w, "Run stopped");

/** The commits of the steps on origin, without winch's record and stop commits. */
function stepCommits(w: World): string[] {
  return git(w.r.origin, "log", "--reverse", "--format=%s", `main..${BRANCH}`)
    .split("\n")
    .filter((subject) => /^(Take|Add) /.test(subject));
}

/** Makes origin refuse a push whose last commit has a subject this pattern matches. */
function refusePushes(w: World, subject = "."): () => void {
  const hook = join(w.r.origin, "hooks", "pre-receive");
  writeFile(
    hook,
    `#!/bin/sh\nwhile read old new ref; do\n  if git log -1 --format=%s "$new" | grep -Eq '${subject}'; then echo "the credential was refused on purpose" >&2; exit 1; fi\ndone\n`,
  );
  chmodSync(hook, 0o755);
  return () => rmSync(hook);
}

/** Refuses every request with the first token once the agent was started for `step`. */
function refuseFrom(w: World, step: string) {
  return (agent: RunAgent) => {
    w.github.refuse = (_, token) => token === FIRST && reached(agent, step);
  };
}

function assertTokenStop(w: World, step: string): void {
  const stopped = record(w).stopped;
  assert.deepEqual([stopped?.reason, stopped?.step], ["token-end", step]);
  const { origin, clone } = tips(w);
  assert.equal(origin, clone, "the stop is committed and pushed");
}

describe("the end of the token (#94)", () => {
  it("reads the one form and knows no end without the variable", () => {
    assert.equal(tokenEnd({}), null);
    assert.equal(
      tokenEnd({ [TOKEN_END_VARIABLE]: "2026-12-14T09:00:00Z" })?.getTime(),
      Date.parse("2026-12-14T09:00:00Z"),
    );
  });

  for (const value of [
    "",
    "soon",
    "2026-12-14",
    "2026-12-14T09:00:00",
    "2026-12-14T09:00:00.000Z",
    "2026-12-14T09:00:00.500Z",
    "+020260-12-14T09:00:00Z",
    "2026-12-14T10:00:00+01:00",
    "2026-02-30T09:00:00Z",
    "1797238800",
    SECOND,
  ]) {
    it(`refuses the start for ${JSON.stringify(value)}, names the variable and not the value`, async () => {
      const w = await world();
      const result = await start(w, { end: value });
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /^winch run: item 1 is not run: WINCH_TOKEN_EXPIRES_AT is set and is not a UTC time of the form YYYY-MM-DDTHH:MM:SSZ/,
      );
      if (value !== "") assert.ok(!result.stderr.includes(value));
      assert.deepEqual(w.github.requests, []);
    });
  }

  it("refuses the start with a token whose end has come, and asks GitHub nothing", async () => {
    const w = await world();
    const result = await start(w, { end: time(0) });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /not run: the GitHub token .* ended at 2026/);
    assert.deepEqual(w.github.requests, []);
  });

  it("does not take a 401 for the end of the token before it worked, nor one to a request without it", async () => {
    const watch = (statuses: number[]) =>
      new TokenWatch(
        {},
        () => new Date(START),
        async () => new Response("{}", { status: statuses.shift() ?? 200 }),
      );
    const url = "https://api.example.invalid/x";
    const headers = { authorization: "Bearer t" };
    const wrong = watch([401, 401]);
    await wrong.fetch(url, { headers });
    await wrong.fetch(url, { headers });
    assert.equal(wrong.gone, false);
    const download = watch([200, 401]);
    await download.fetch(url, { headers });
    await download.fetch(url, {});
    assert.equal(download.gone, false);
    const alone = watch([200, 401]);
    await alone.fetch(url, {});
    await alone.fetch(url, { headers });
    assert.equal(alone.gone, false);
    const ended = watch([200, 401]);
    await ended.fetch(url, { headers });
    await ended.fetch(url, { headers });
    assert.equal(ended.refusal, "GitHub answered 401 to GET /x: no message");
  });
});

describe("winch run: a clean stop before the token ends (#94)", () => {
  it("starts no further step, pushes what is finished, names the token, and a second start with a new token ends as a run without an end does", async () => {
    const w = await world();
    const first = await start(w, {
      end: time(60),
      // Phase 1 takes 20 minutes: 40 are left when it is done.
      minutes: (agent) => (reached(agent, "phase 1") ? 20 : 0),
    });
    assert.equal(first.code, 3, first.stderr);
    assert.deepEqual(first.steps, ["plan", "plan-review", "phase 1"]);
    assertTokenStop(w, "phase");
    assert.notEqual(record(w).phases[0]?.commit ?? null, null);
    assert.match(
      first.stderr,
      /^winch run: stopped at phase for item 1: the GitHub token in GITHUB_TOKEN or GH_TOKEN is running out: it ends at 2026-12-14T09:00:00/m,
    );
    const [event, ...more] = stopEvents(w);
    assert.deepEqual(more, []);
    assert.match(event ?? "", /the GitHub token in GITHUB\\_TOKEN/);
    assert.ok(!w.github.labels.has("winch:needs-human"));

    const second = await start(w, {
      token: SECOND,
      end: time(90),
      minutes: () => 25,
      work: originClone(w),
    });
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(second.steps, ["phase 2", "review"]);

    const other = await world();
    const whole = await start(other);
    assert.equal(whole.code, 0, whole.stderr);
    const last = (text: string) => /^Run: item 1 is done: .*$/m.exec(text)?.[0];
    assert.equal(last(second.stdout), last(whole.stdout));
    assert.deepEqual(stepCommits(w), stepCommits(other));
    const end = ({ phases, rounds, stopped }: ExecutionRecord) => ({
      phases: phases.map(({ phase, fixAttempts }) => [phase, fixAttempts]),
      rounds,
      stopped,
    });
    assert.deepEqual(end(record(w)), end(record(other)));
    assert.equal(w.github.pulls.length, 1);
    assert.equal(stateComments(w).length, 1);
    assert.ok(!w.github.labels.has("winch:needs-human"));
  });

  it("ends before the station --until names with exit 4 when the token runs short there, with no stop (#76)", async () => {
    const w = await world();
    const result = await start(w, {
      args: ["--until", "phase"],
      end: time(60),
      // Plan review done at 20 minutes: 40 are left, fewer than a station needs.
      minutes: (agent) => (reached(agent, "plan-review") ? 20 : 0),
    });
    assert.equal(result.code, 4, result.stderr);
    assert.deepEqual(result.steps, ["plan", "plan-review"]);
    assert.match(
      result.stdout,
      /^Run: item 1 ends before phase 1, as --until phase asks$/m,
    );
    assert.equal(record(w).stopped, null);
    const { origin, clone } = tips(w);
    assert.equal(origin, clone);
    assert.doesNotMatch(
      git(w.r.origin, "log", "--format=%s", `main..${BRANCH}`),
      /^Stop the run/m,
    );
    assert.deepEqual(stopEvents(w), []);
    assert.ok(!w.github.labels.has("winch:needs-human"));
  });

  it("starts a station with exactly 45 minutes left and none with a second less", async () => {
    const enough = await world();
    const all = await start(enough, { end: time(45) });
    assert.equal(all.code, 0, all.stderr);
    const short = await world();
    const none = await start(short, { end: time(45 - 1 / 60) });
    assert.equal(none.code, 3, none.stderr);
    assert.deepEqual(none.steps, []);
    assertTokenStop(short, "plan");
  });

  it("stops before an attempt that would be made again, and before the pull request", async () => {
    const again = await world();
    const red = await start(again, {
      turns: { ...WHOLE, plan: [{ incomplete: true }, { phases: 1 }] },
      end: time(60),
      minutes: (agent) => (reached(agent, "plan") ? 20 : 0),
    });
    assert.equal(red.code, 3, red.stderr);
    assert.deepEqual(red.steps, ["plan"]);
    assertTokenStop(again, "plan");
    const last = await world();
    const phased = await start(last, {
      end: time(60),
      minutes: (agent) => (reached(agent, "phase 2") ? 20 : 0),
    });
    assert.equal(phased.code, 3, phased.stderr);
    assertTokenStop(last, "pull-request");
    assert.equal(last.github.pulls.length, 0);
  });

  it("exits 1 when this start finished no station", async () => {
    const w = await world();
    assert.equal((await start(w, { end: time(30) })).code, 3);
    const second = await start(w, { end: time(30) });
    assert.equal(second.code, 1);
    assert.deepEqual(second.steps, []);
    assert.match(second.stderr, /This start finished no station/);
    assertTokenStop(w, "plan");
  });

  it("changes nothing for a token without a known end, however long the run takes", async () => {
    const w = await world();
    const result = await start(w, {
      minutes: (agent) => agent.seen().length * 600,
    });
    assert.equal(result.code, 0, result.stderr);
  });
});

describe("winch run: a 401 in the middle of a step (#94)", () => {
  it("stops with the token as the reason, not with a bare 401, and starts no further step", async () => {
    const w = await world();
    const result = await start(w, { arm: refuseFrom(w, "phase 1") });
    assert.equal(result.code, 3, result.stderr);
    assert.deepEqual(result.steps, ["plan", "plan-review", "phase 1"]);
    assertTokenStop(w, "phase");
    assert.match(
      result.stderr,
      /^winch run: stopped at phase for item 1: the GitHub token in GITHUB_TOKEN or GH_TOKEN expired or was revoked while the run went on: GitHub answered 401 to [A-Z]+ \S+: Bad credentials$/m,
    );
    assert.doesNotMatch(result.stderr, /^winch run: GitHub answered 401/m);
    const second = await start(w, { token: SECOND, work: originClone(w) });
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(second.steps, ["phase 2", "review"]);
    assert.equal(stateComments(w).length, 1);
  });

  it("exits 1 with the same reason when the first station of the start did not start, and keeps what GitHub said", async () => {
    const w = await world();
    await start(w, { end: time(30) });
    let reads = 0;
    const result = await start(w, {
      arm: () => {
        // The run opens the item, and the step reads it again.
        w.github.refuse = (request) =>
          request === "GET /repos/acme/widgets/issues/1" && ++reads > 1;
      },
    });
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(result.steps, []);
    assertTokenStop(w, "plan");
    assert.match(
      result.stderr,
      /^plan was not started: GitHub answered 401 to GET \/repos\/acme\/widgets\/issues\/1: Bad credentials$/m,
    );
  });

  it("does not count a station that was committed and not pushed, and keeps what git said", async () => {
    for (const finished of [false, true]) {
      const w = await world();
      if (!finished) await start(w, { end: time(30) });
      const step = finished ? "plan-review" : "plan";
      refusePushes(w, `^(Add the ${step} |Stop|Record)`);
      const result = await start(w, { arm: refuseFrom(w, step) });
      assert.equal(result.code, finished ? 3 : 1, result.stderr);
      assert.match(
        result.stderr,
        /^plan(-review \(round 1\))? failed: cannot push (?:(?!The push failed)[\s\S])*the credential was refused on purpose/m,
      );
      assert.match(
        result.stderr,
        /stopped at .*: the GitHub token .*expired or was revoked/,
      );
      assert.notEqual(tips(w).origin, tips(w).clone);
    }
  });

  it("takes a push that fails after the known end for the token's, and one before it for its own cause", async () => {
    for (const minutes of [70, 10]) {
      const w = await world();
      const allow = refusePushes(w, "^Add the plan ");
      const result = await start(w, {
        end: time(60),
        minutes: (agent) => (reached(agent, "plan") ? minutes : 0),
      });
      allow();
      assert.equal(result.code, minutes === 70 ? 3 : 1, result.stderr);
      assert.equal(
        record(w).stopped?.reason,
        minutes === 70 ? "token-end" : "publish-failed",
      );
      assert.match(
        result.stderr,
        /plan failed(?: \(publish-failed\))?: cannot push (?:(?!The push failed)[\s\S])*the credential was refused on purpose/,
      );
    }
  });

  it("stops when the item cannot be opened again after an attempt that posted nothing", async () => {
    const w = await world();
    const result = await start(w, {
      turns: { ...WHOLE, plan: [{ incomplete: true }, { phases: 1 }] },
      arm: refuseFrom(w, "plan"),
    });
    assert.equal(result.code, 3, result.stderr);
    assert.deepEqual(result.steps, ["plan"]);
    assertTokenStop(w, "plan");
    assert.match(
      result.stderr,
      /^GitHub answered 401 to GET \/repos\/acme\/widgets\/issues\/1: Bad credentials$/m,
    );
  });

  it("says why the start was refused when the comment that says so is refused too", async () => {
    const w = await world();
    await start(w, { end: time(30) });
    const result = await start(w, {
      env: ON_CI,
      arm: () => {
        w.github.refuse = (request) =>
          request === "POST /repos/acme/widgets/issues/1/comments";
      },
    });
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(result.steps, []);
    assertTokenStop(w, "plan");
    assert.match(
      result.stderr,
      /^plan was not started: refused to start plan for item 1 on CI: .*alice/m,
    );
  });

  it("ends with the signal's exit code, and stops nothing, when a signal comes after the end", async () => {
    const w = await world();
    const pending = start(w, {
      turns: { ...WHOLE, plan: [{ hang: true }] },
      end: time(60),
      minutes: (agent) => {
        if (!reached(agent, "plan")) return 0;
        return 70;
      },
      arm: (agent) => {
        const timer = setInterval(() => {
          if (!reached(agent, "plan")) return;
          clearInterval(timer);
          process.kill(process.pid, "SIGINT");
        }, 25);
        cleanups.push(() => clearInterval(timer));
      },
    });
    const result = await pending;
    assert.equal(result.code, 130, result.stderr);
    assert.equal(record(w).stopped, null);
    assert.deepEqual(stopEvents(w), []);
  });

  it("stops when opening the pull request is refused, and the next start opens the one", async () => {
    const w = await world();
    const result = await start(w, {
      arm: () => {
        w.github.refuse = (request, token) =>
          token === FIRST && request === "POST /repos/acme/widgets/pulls";
      },
    });
    assert.equal(result.code, 3, result.stderr);
    assertTokenStop(w, "pull-request");
    assert.match(result.stderr, /^winch's pull-request failed: .*401/m);
    const second = await start(w, { token: SECOND });
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(second.steps, ["review"]);
    assert.equal(w.github.pulls.length, 1);
  });

  it("stops when the comments cannot be read for an answer", async () => {
    const w = await world();
    const asked = await start(w, {
      turns: { ...WHOLE, plan: [{ questions: ["How long?"] }] },
    });
    assert.equal(asked.code, 1);
    assert.equal(record(w).stopped?.reason, "open-question");
    const result = await start(w, {
      arm: () => {
        w.github.refuse = (request) =>
          request === "GET /repos/acme/widgets/issues/1/comments";
      },
    });
    assert.equal(result.code, 1);
    assert.deepEqual(result.steps, []);
    assert.equal(record(w).stopped?.reason, "token-end");
    assert.match(result.stderr, /^the comments of item 1 could not be read/m);
  });

  it("stops when a phase's way back to plan, or its record, cannot be pushed with a dead token", async () => {
    const back = await world();
    refusePushes(back, "^(Send|Stop)");
    const sent = await start(back, {
      turns: { ...WHOLE, phase: [{ stop: "The plan is wrong.", back: true }] },
      arm: refuseFrom(back, "phase 1"),
    });
    assert.equal(sent.code, 3, sent.stderr);
    assert.match(sent.stderr, /stopped at .*: the GitHub token/);
    assert.match(sent.stderr, /^phase 1 sends the run back to plan, and /m);

    const unrecorded = await world();
    await start(unrecorded, {
      end: time(60),
      minutes: (agent) => (reached(agent, "plan-review") ? 20 : 0),
    });
    refusePushes(unrecorded, "^(Record|Stop)");
    const phase = await start(unrecorded, {
      arm: refuseFrom(unrecorded, "phase 1"),
    });
    assert.equal(phase.code, 1, phase.stderr);
    assert.match(phase.stderr, /stopped at .*: the GitHub token/);
    assert.match(phase.stderr, /^phase 1 is not recorded as done: /m);
  });

  it("keeps the plain error of a token that never worked, and stops nothing", async () => {
    const w = await world();
    const result = await start(w, {
      arm: () => {
        w.github.refuse = () => true;
      },
    });
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      "winch run: GitHub answered 401 to GET /repos/acme/widgets/issues/1: Bad credentials\n",
    );
    assert.deepEqual(w.github.comments, []);
    assert.equal(git(w.r.origin, "branch", "--list", BRANCH), "");
  });

  it("keeps the reason of a stop that needs a person, with exit 1", async () => {
    const cases: Array<[string, Record<string, Turn[]>, string]> = [
      ["plan", { plan: [{ questions: ["How long?"] }] }, "open-question"],
      ["plan", { plan: [{ exit: 1 }] }, "agent-exit"],
      ["phase 1", { plan: [{ phases: 2, human: 1 }] }, "human-check"],
      ["phase 1", { phase: [{ stop: "Nobody said." }] }, "phase-stop"],
    ];
    for (const [step, turns, reason] of cases) {
      const w = await world();
      const result = await start(w, {
        turns: { ...WHOLE, ...turns },
        arm: refuseFrom(w, step),
      });
      assert.equal(result.code, 1, result.stderr);
      assert.equal(record(w).stopped?.reason, reason);
    }
  });

  it("ends done when the review approved, and commits nothing after it", async () => {
    const w = await world();
    const result = await start(w, { arm: refuseFrom(w, "review") });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(record(w).stopped, null);
  });

  it("never prints or stores the token", async () => {
    for (const clean of [true, false]) {
      const w = await world();
      const result = await start(w, {
        ...(clean
          ? { end: time(60), minutes: (a) => (reached(a, "plan") ? 20 : 0) }
          : { arm: refuseFrom(w, "plan") }),
      });
      assert.equal(result.code, 3, result.stderr);
      const texts = [
        result.stdout,
        result.stderr,
        JSON.stringify(w.github.comments),
        git(w.r.origin, "log", "-p", `main..${BRANCH}`),
      ];
      for (const text of texts) assert.ok(!text.includes(FIRST));
    }
  });
});

describe("winch run: a head that a binding review judges (#94)", () => {
  /**
   * An item at its code review, round 1 committed with a request for changes: the head of the
   * pull request, which is returned, is what `winch publish-review` gives its verdict. `stopped`
   * null is what a review on CI leaves; else the stop of a token before the fix is kept.
   */
  async function reviewed(w: World, stopped: "null" | "kept"): Promise<string> {
    const first = await start(w, {
      turns: { ...WHOLE, review: [{ verdict: "request-changes" }] },
      end: time(60),
      minutes: (agent) => (reached(agent, "review") ? 20 : 0),
    });
    assert.equal(first.code, 3, first.stderr);
    assertTokenStop(w, "fix");
    if (stopped === "null") {
      const dir = originClone(w);
      writeFile(
        join(dir, RECORD),
        `${JSON.stringify({ ...record(w), stopped: null }, null, 2)}\n`,
      );
      git(dir, "commit", "--quiet", "-am", "As a review on CI leaves it");
      git(dir, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
    }
    return tips(w).origin;
  }

  /** Takes every comment away; the one put there keeps the server, which counts, from giving an id again. */
  function loseComments(w: World): void {
    const other = { id: 8000, issue: 1, body: "x", at: time(0) };
    w.github.comments.splice(0, Infinity, other);
  }

  function publish(w: World, commit: string, state: string): void {
    const login = "winch-reviewer[bot]";
    w.github.reviews.push({ pull: 100, login, commit, state });
  }

  it("does not exist before the pull request, so a token that runs short or is refused between two phases gets the stop with its commit", async () => {
    const short = await world(BINDING);
    const result = await start(short, {
      env: ON_CI,
      end: time(60),
      minutes: (agent) => (reached(agent, "phase 1") ? 20 : 0),
    });
    assert.equal(result.code, 3, result.stderr);
    assert.deepEqual(result.steps, ["plan", "plan-review", "phase 1"]);
    assertTokenStop(short, "phase");
    assert.equal(stopEvents(short).length, 1);
    assert.ok(!short.github.labels.has("winch:needs-human"));
    // Here the stop comes at the top of a turn, before winch looked for a verdict.
    const gone = await world(BINDING);
    const refused = await start(gone, {
      env: ON_CI,
      arm: refuseFrom(gone, "phase 1"),
    });
    assert.equal(refused.code, 3, refused.stderr);
    assert.deepEqual(refused.steps, ["plan", "plan-review", "phase 1"]);
    assertTokenStop(gone, "phase");
  });

  it("gets no commit from a start that only waited and could not read the verdict, with exit 1", async () => {
    const w = await world(BINDING);
    const head = await reviewed(w, "null");
    const events = stopEvents(w).length;
    const result = await start(w, {
      env: ON_CI,
      arm: () => {
        w.github.refuse = (request) =>
          request === "GET /repos/acme/widgets/pulls/100";
      },
    });
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(result.steps, []);
    assert.match(
      result.stderr,
      /^winch run: item 1 is left as it is at \w+, without a commit, .*: the GitHub token in GITHUB_TOKEN or GH_TOKEN expired or was revoked while the run went on: GitHub answered 401/m,
    );
    assert.match(result.stderr, /cannot read the binding verdict .*401/);
    assert.match(
      result.stderr,
      /^Give the run a new token in GITHUB_TOKEN or GH_TOKEN, with its end in WINCH_TOKEN_EXPIRES_AT /m,
    );
    assert.deepEqual(tips(w), { origin: head, clone: head });
    assert.equal(stopEvents(w).length, events);
    const next = await start(w, {
      env: ON_CI,
      token: SECOND,
      arm: () => {
        w.github.refuse = () => false;
      },
    });
    assert.equal(next.code, 0, next.stderr);
    assert.match(next.stdout, /^Run: item 1 waits: /m);
  });

  it("gets no commit from a start that finished a station and then lost the token, with exit 3", async () => {
    const comment = "POST /repos/acme/widgets/issues/100/comments";
    // The first loses the token while the verdict is read, the second in the station itself.
    for (const lost of ["GET /repos/acme/widgets/pulls/100", comment]) {
      const w = await world(BINDING);
      const first = await start(w, {
        end: time(60),
        minutes: (agent) => (reached(agent, "phase 2") ? 20 : 0),
      });
      assert.equal(first.code, 3, first.stderr);
      assertTokenStop(w, "pull-request");
      let head: string | null = null;
      const result = await start(w, {
        env: ON_CI,
        arm: () => {
          w.github.refuse = (request) => {
            const commented = w.github.comments.some((c) => c.issue === 100);
            if (request !== lost || (lost !== comment && !commented)) {
              return false;
            }
            head ??= tips(w).origin;
            return true;
          };
        },
      });
      assert.equal(result.code, 3, result.stderr);
      assert.deepEqual(result.steps, []);
      assert.match(result.stdout, /^Run: pull-request for item 1$/m);
      assert.match(
        result.stderr,
        /^winch run: item 1 is left as it is at \w+, without a commit, .*: the GitHub token .* expired or was revoked/m,
      );
      assert.notEqual(head, null);
      assert.deepEqual(tips(w), { origin: head, clone: head });
      assert.equal(record(w).stopped, null);
    }
  });

  it("gets no commit for a state comment that is gone while the run waits or is done", async () => {
    for (const state of [null, "APPROVED"]) {
      const w = await world(BINDING);
      const head = await reviewed(w, "kept");
      if (state !== null) publish(w, head, state);
      loseComments(w);
      const result = await start(w, { env: ON_CI, token: SECOND });
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stdout,
        state === null ? /^Run: item 1 waits: /m : /^Run: item 1 is done: /m,
      );
      assert.match(
        result.stderr,
        /the state comment on item 1 .* cannot be found/,
      );
      assert.deepEqual(tips(w), { origin: head, clone: head });
      assert.deepEqual(stateComments(w), []);
    }
  });

  const FIXED = {
    fix: [{}],
    review: [{ verdict: "approve" as const }],
  };
  /** The stand-in fix, made again after a red check as the registered one is. */
  const REPAIRED = {
    ...STAND_IN_STEPS,
    fix: {
      ...(STAND_IN_STEPS.fix as (typeof STAND_IN_STEPS)[string]),
      retry: ["checks-failed"],
    },
  };
  /** The next start with a good token does the fix and has it reviewed. */
  async function assertFixGoesOn(w: World): Promise<void> {
    const next = await start(w, {
      turns: FIXED,
      env: ON_CI,
      token: SECOND,
      steps: REPAIRED,
    });
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(next.steps, ["fix", "review"]);
  }

  it("keeps its published request for changes when the token ends before the fix, and the next start does the fix", async () => {
    for (const why of ["is running out", "expired or was revoked"]) {
      const short = why === "is running out";
      const w = await world(BINDING);
      const head = await reviewed(w, "null");
      publish(w, head, "CHANGES_REQUESTED");
      const events = stopEvents(w).length;
      let reads = 0;
      w.github.refuse = (request, token) =>
        !short &&
        token === FIRST &&
        // The run opens the item, and the step reads it again.
        request === "GET /repos/acme/widgets/issues/1" &&
        ++reads > 1;
      const result = await start(w, {
        env: ON_CI,
        ...(short ? { end: time(30) } : {}),
      });
      assert.equal(result.code, 1, result.stderr);
      assert.deepEqual(result.steps, []);
      assert.match(
        result.stderr,
        new RegExp(
          `^winch run: item 1 is left as it is at fix, without a commit, .*: the GitHub token .*${why}`,
          "m",
        ),
      );
      assert.deepEqual(tips(w), { origin: head, clone: head });
      assert.equal(stopEvents(w).length, events);
      await assertFixGoesOn(w);
    }
  });

  it("keeps it after a red attempt of the fix too, with exit 1, and the next start in the clone goes on from the count", async () => {
    for (const how of ["short", "refused"]) {
      const w = await world(BINDING);
      const head = await reviewed(w, "null");
      publish(w, head, "CHANGES_REQUESTED");
      const result = await start(w, {
        turns: { fix: [{ red: true }] },
        env: ON_CI,
        steps: REPAIRED,
        ...(how === "short"
          ? {
              end: time(60),
              minutes: (agent: RunAgent) => (reached(agent, "fix") ? 20 : 0),
            }
          : { arm: refuseFrom(w, "fix") }),
      });
      assert.equal(result.code, 1, result.stderr);
      assert.deepEqual(result.steps, ["fix"]);
      assert.match(
        result.stderr,
        /fix \(round 1\) is attempted again \(1 of 2\)/,
      );
      assert.match(
        result.stderr,
        /^winch run: item 1 is left as it is at fix, without a commit/m,
      );
      assert.deepEqual(tips(w), { origin: head, clone: head });
      await assertFixGoesOn(w);
      assert.equal(record(w).rounds.codeReview[0]?.fixAttempts, 1);
    }
  });

  it("gets the stop with its commit when the fix is committed and its push was refused", async () => {
    const w = await world(BINDING);
    const head = await reviewed(w, "null");
    publish(w, head, "CHANGES_REQUESTED");
    const allow = refusePushes(w, "^(Add|Stop)");
    const result = await start(w, {
      turns: FIXED,
      env: ON_CI,
      arm: refuseFrom(w, "fix"),
    });
    allow();
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(result.steps, ["fix"]);
    assert.match(result.stderr, /^winch run: stopped at review \(round 2\)/m);
    assert.equal(tips(w).origin, head);
    const subjects = git(w.r.work, "log", "--format=%s", `${head}..${BRANCH}`);
    assert.match(
      subjects,
      /^Stop the run of item 1 at review \(round 2\): token-end\n/,
    );
  });

  it("stays for the fix when the state comment is gone, and the fix writes it", async () => {
    const w = await world(BINDING);
    const head = await reviewed(w, "kept");
    publish(w, head, "CHANGES_REQUESTED");
    loseComments(w);
    // After the red attempt the run reads the verdict again, which a commit would have lost.
    const result = await start(w, {
      turns: { ...FIXED, fix: [{ red: true }, {}] },
      env: ON_CI,
      token: SECOND,
      steps: REPAIRED,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.steps, ["fix", "fix", "review"]);
    assert.equal(stateComments(w).length, 1);
  });

  it("gets no stop when the token is refused during the review that then waits for its verdict", async () => {
    const w = await world(BINDING);
    const first = await start(w, {
      end: time(60),
      minutes: () => (w.github.pulls.length > 0 ? 20 : 0),
    });
    assert.equal(first.code, 3, first.stderr);
    assertTokenStop(w, "review");
    const result = await start(w, {
      turns: { ...WHOLE, review: [{ verdict: "request-changes" }] },
      env: ON_CI,
      token: SECOND,
      arm: (agent) => {
        w.github.refuse = () => reached(agent, "review");
      },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.steps, ["review"]);
    assert.match(result.stdout, /^Run: item 1 waits: review round 1 says/m);
    assert.match(result.stderr, /GitHub answered 401/);
    assert.equal(record(w).stopped, null);
    assert.equal(tips(w).origin, tips(w).clone);
  });
});

describe("winch run: the state comment a 401 kept from being written (#94)", () => {
  it("is written by the next start, before any station, and appears once", async () => {
    const w = await world();
    const first = await start(w, { arm: refuseFrom(w, "plan") });
    assert.equal(first.code, 3, first.stderr);
    assert.equal(stateComments(w).length, 0);
    // Too little is left for a station, so what is written is the start's own.
    const second = await start(w, {
      token: SECOND,
      end: time(30),
      work: originClone(w),
    });
    assert.equal(second.code, 1, second.stderr);
    assert.deepEqual(second.steps, []);
    const [comment, ...more] = stateComments(w);
    assert.deepEqual(more, []);
    assert.match(comment ?? "", /^- \*\*Step:\*\* winch run$/m);
    assert.match(
      comment ?? "",
      /^- \*\*Outcome:\*\* started again after the stop token-end$/m,
    );
    assert.match(comment ?? "", /^- \*\*Attempts:\*\* 1$/m);
    assert.notEqual(record(w).stateComment, null);
    const third = await start(w, { token: SECOND, work: originClone(w) });
    assert.equal(third.code, 0, third.stderr);
    assert.equal(stateComments(w).length, 1);
    assert.equal(
      record(w).stateComment,
      String(w.github.comments.find((c) => c.body === stateComments(w)[0])?.id),
    );
  });

  it("overwrites the comment it has, after the token's stop and after one for a person's check", async () => {
    for (const turns of [
      WHOLE,
      { ...WHOLE, plan: [{ phases: 2, human: 1 }] },
    ]) {
      const w = await world();
      await start(w, { turns, arm: refuseFrom(w, "phase 1") });
      assert.match(stateComments(w)[0] ?? "", /^- \*\*Attempts:\*\* 2$/m);
      await start(w, { token: SECOND, end: time(30) });
      assert.equal(stateComments(w).length, 1);
      assert.match(stateComments(w)[0] ?? "", /^- \*\*Attempts:\*\* 3$/m);
    }
  });

  it("is found missing in another clone when not even the stop reached origin", async () => {
    const w = await world();
    const allow = refusePushes(w, "^(Record|Stop)");
    const first = await start(w, { arm: refuseFrom(w, "plan") });
    allow();
    assert.equal(first.code, 3, first.stderr);
    assert.equal(record(w).stopped, null);
    const second = await start(w, {
      token: SECOND,
      end: time(30),
      work: originClone(w),
    });
    assert.equal(second.code, 1, second.stderr);
    assert.equal(stateComments(w).length, 1);
    assert.match(
      stateComments(w)[0] ?? "",
      /^- \*\*Outcome:\*\* started again; the publishing of the last step had not ended$/m,
    );
  });

  it("is written anew when the stored one is gone, and not at all for an item no step worked on", async () => {
    const w = await world();
    await start(w, { arm: refuseFrom(w, "phase 1") });
    const gone = w.github.comments.findIndex((c) =>
      c.body.startsWith("### winch state"),
    );
    w.github.comments.splice(gone, 1);
    // The server numbers comments by their count, so the number is free again for another one.
    w.github.comments.push({ id: 8000, issue: 1, body: "x", at: time(0) });
    const second = await start(w, { token: SECOND, end: time(30) });
    assert.match(second.stderr, /cannot be found; winch writes a new one/);
    assert.equal(stateComments(w).length, 1);

    const taken = await world();
    await start(taken, { end: time(30) });
    await start(taken, { end: time(30) });
    assert.equal(stateComments(taken).length, 0);
  });

  it("has its identifier on origin at once, also when nothing after it is pushed", async () => {
    const w = await world();
    await start(w, { arm: refuseFrom(w, "plan") });
    assert.equal(record(w).stateComment, null);
    refusePushes(w, "^(Add|Stop)");
    const second = await start(w, { token: SECOND });
    assert.equal(second.code, 1, second.stderr);
    assert.deepEqual(second.steps, ["plan-review"]);
    assert.match(second.stderr, /The push failed/);
    assert.equal(stateComments(w).length, 1);
    assert.notEqual(record(w).stateComment, null);
  });

  it("is not written a second time when the stored one cannot be written for another reason than that it is gone", async () => {
    const w = await world();
    await start(w, { arm: refuseFrom(w, "phase 1") });
    const stored = record(w).stateComment;
    let failed = 0;
    const second = await start(w, {
      token: SECOND,
      fetch: async (url, init) =>
        init.method === "PATCH" &&
        url.endsWith(`/issues/comments/${stored}`) &&
        failed++ === 0
          ? new Response('{"message":"Server Error"}', { status: 500 })
          : fetch(url, init),
    });
    assert.equal(second.code, 0, second.stderr);
    assert.match(
      second.stderr,
      /^winch run: the state comment on item 1 was not written: GitHub answered 500 .*; the next step writes it$/m,
    );
    assert.equal(stateComments(w).length, 1);
    assert.equal(record(w).stateComment, stored);
    assert.match(stateComments(w)[0] ?? "", /^- \*\*Step:\*\* review$/m);
  });

  it("goes on when GitHub fails to write it, and the next step writes it", async () => {
    const w = await world();
    await start(w, { arm: refuseFrom(w, "plan") });
    let failed = 0;
    const second = await start(w, {
      token: SECOND,
      fetch: async (url, init) =>
        init.method === "POST" &&
        url.endsWith("/issues/1/comments") &&
        failed++ === 0
          ? new Response('{"message":"Server Error"}', { status: 500 })
          : fetch(url, init),
    });
    assert.equal(second.code, 0, second.stderr);
    assert.match(
      second.stderr,
      /^winch run: the state comment on item 1 was not written: GitHub answered 500 .*; the next step writes it$/m,
    );
    assert.equal(stateComments(w).length, 1);
  });

  it("stops again when it is refused again, and the start after that writes it", async () => {
    const w = await world();
    await start(w, { arm: refuseFrom(w, "plan") });
    const issue = "POST /repos/acme/widgets/issues/1/comments";
    let refused = 0;
    const real = w.github.refuse;
    const second = await start(w, {
      token: SECOND,
      arm: () => {
        w.github.refuse = (request, token) =>
          real(request, token) || (request === issue && refused++ === 0);
      },
    });
    assert.equal(second.code, 1, second.stderr);
    assert.deepEqual(second.steps, []);
    assert.match(second.stderr, /the state comment on item 1 was not written/);
    const third = await start(w, { token: SECOND });
    assert.equal(third.code, 0, third.stderr);
    assert.equal(stateComments(w).length, 1);
  });
});

/** Another machine's clone of the item's branch, whose origin names the same repository. */
function originClone(w: World): string {
  const dir = cloneBranch(w.r);
  githubOrigin(w.r, dir);
  return dir;
}
