import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Answer,
  answerIn,
  answersQuestion,
  answersText,
  readAnswers,
  sha256Of,
} from "../src/answers.ts";
import { checkCompleteness } from "../src/completeness.ts";
import { run } from "../src/main.ts";
import type { ExecutionRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { STEPS, type StepDefinition } from "../src/steps.ts";
import { TrackerError } from "../src/tracker/contract.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RunAgent,
  runAgent,
  type Seen,
  STAND_IN_STEPS,
  type Turn,
} from "./helpers/run-agent.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import {
  BRANCH,
  cloneBranch,
  envWith,
  type FaultyTracker,
  ITEM_DIR,
  onOrigin,
  trackerWith,
} from "./helpers/step-run.ts";

// An answer to a stopped run, given in a comment on the item (#65).

const scratch = mkdtempSync(join(tmpdir(), "winch-answer-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const ANSWERS = `${ITEM_DIR}/answers.md`;
const PLAN = `${ITEM_DIR}/plan.md`;
const QUESTION = "How long are logs kept: 30 or 90 days?";
const REAL: Record<string, StepDefinition> = {
  ...STAND_IN_STEPS,
  phase: STEPS.phase as StepDefinition,
};

/** The clock of the machine while a run stops; the comments are timed against it. */
const STOPPED_AT = "2026-12-01T13:00:00Z";
const LATER = "2026-12-01T13:05:00Z";

interface World {
  r: Repos;
  tracker: FaultyTracker;
}

function world(
  allowed: readonly string[] = ["alice"],
  limits = "{ rounds: 3, fix-attempts: 2 }",
): World {
  const r = makeRepos({
    [SETUP_PATH]: `${allowing(MAIN_SETUP, allowed)}checks: ["true"]\nlimits: ${limits}\n`,
  });
  repos.push(r);
  return { r, tracker: trackerWith() };
}

/** `winch run 1` on a machine whose clock stands at `clock` for every commit. */
async function runAt(
  w: World,
  turns: Record<string, Turn[]>,
  clock = STOPPED_AT,
  work = w.r.work,
) {
  const agent: RunAgent = runAgent(scratch, turns);
  let stdout = "";
  let stderr = "";
  const code = await run(
    ["run", "1"],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    {
      cwd: work,
      env: envWith(agent.bin, { GIT_COMMITTER_DATE: clock }),
      tracker: () => w.tracker,
      host: () => new MemoryHost(),
      steps: REAL,
    },
  );
  return { code, stdout, stderr, seen: agent.seen() };
}

function starts(seen: Seen[]): string[] {
  return seen.map(({ step, round, phase }) =>
    phase !== null
      ? `${step} ${phase}`
      : round !== null
        ? `${step} round ${round}`
        : step,
  );
}

/** The bodies of the item's event comments of one kind, by the heading it shows. */
function events(w: World, heading: string): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => String(comment.body))
    .filter((body) => body.startsWith(`### ${heading}`));
}

function say(w: World, text: string, actor = "alice", at = LATER): string {
  return w.tracker.addComment("1", text, actor, at);
}

function record(w: World): ExecutionRecord {
  return JSON.parse(onOrigin(w.r, `${ITEM_DIR}/execution-record.json`));
}

async function needsHuman(w: World): Promise<boolean> {
  return (await w.tracker.read("1")).signals.includes("needs-human");
}

function hasAnswers(w: World): boolean {
  return (
    git(w.r.origin, "ls-tree", `refs/heads/${BRANCH}`, ANSWERS).trim() !== ""
  );
}

function committed(w: World): Answer[] {
  const text = git(w.r.origin, "cat-file", "blob", `${BRANCH}:${ANSWERS}`);
  return readAnswers(Buffer.from(`${text.trimEnd()}\n`)) ?? [];
}

const REST: Record<string, Turn[]> = {
  plan: [{ phases: 1 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
  review: [{ verdict: "approve" }],
};
/** REST with another text of the plan, so that it is not the one a failed attempt left. */
const AFRESH: Record<string, Turn[]> = {
  ...REST,
  plan: [{ phases: 1, endState: "The item is done afresh." }],
};
const ASKS: Record<string, Turn[]> = {
  ...REST,
  plan: [{ phases: 1, questions: [QUESTION] }],
};

/** Makes origin refuse every push that holds a plan; the function it returns lets them in again. */
function refusePushes(w: World): () => void {
  const hook = join(w.r.origin, "hooks/pre-receive");
  writeFile(
    hook,
    `#!/bin/sh\nwhile read old new ref; do\n  if git cat-file -e "$new:${PLAN}"; then exit 1; fi\ndone\nexit 0\n`,
  );
  chmodSync(hook, 0o755);
  return () => rmSync(hook);
}

const OFFERS = /Or answer here|\/winch answer/;
const COUNTS = /Not taken as an answer/;

/** A run that stopped on the open question of its plan. */
async function asked(w: World, clock = STOPPED_AT): Promise<void> {
  const result = await runAt(w, ASKS, clock);
  assert.equal(result.code, 1, result.stderr);
  assert.equal(record(w).stopped?.reason, "open-question");
}

/** A run that stopped on the `## Stop` of phase 1. */
async function stoppedAtPhase(w: World, turn: Turn): Promise<void> {
  const result = await runAt(w, { ...REST, phase: [turn] });
  assert.equal(result.code, 1, result.stderr);
  assert.equal(record(w).stopped?.reason, "phase-stop");
}

describe("/winch answer: the open question of a plan (#65)", () => {
  it("commits the answer verbatim in answers.md, posts one answer event, hands it to plan and goes on to plan-review", async () => {
    const w = world();
    await asked(w);
    const plan = git(w.r.origin, "cat-file", "blob", `${BRANCH}:${PLAN}`);
    const id = say(w, "/winch answer 90 days");
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(result.seen), [
      "plan",
      "plan-review round 1",
      "phase 1",
      "review round 1",
    ]);
    const [answer, ...more] = committed(w);
    assert.deepEqual(more, []);
    assert.deepEqual(answer, {
      file: "plan.md",
      sha256: sha256Of(Buffer.from(`${plan.trimEnd()}\n`)),
      asked: `- ${QUESTION}`,
      comment: id,
      author: "alice",
      at: LATER,
      text: "90 days",
    });
    // The plan step found the file where the skill reads it.
    assert.match(result.seen[0]?.answers ?? "", /^> 90 days$/m);
    const posted = events(w, "Answer accepted");
    assert.equal(posted.length, 1);
    assert.match(posted[0] ?? "", /^- 90 days$/m);
    assert.match(posted[0] ?? "", /^- \*\*The run goes back to:\*\* plan$/m);
    assert.equal(record(w).stopped, null);
    assert.equal(await needsHuman(w), false);
    // The answer and the record went in before the plan was written again.
    assert.match(
      git(w.r.origin, "log", "--format=%s", BRANCH),
      /^Take 1 answer to plan\.md of item 1$/m,
    );
    assert.equal(
      git(w.r.work, "status", "--porcelain", "--untracked-files=all"),
      "",
    );
  });

  it("keeps needs-human until the plan step that takes the answer completes", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    // A failed attempt's stop sets the signal again, so only the moment of a clear shows whether
    // the plan on the branch still held the question then.
    const openWhenCleared: boolean[] = [];
    const clear = w.tracker.clearSignal.bind(w.tracker);
    w.tracker.clearSignal = async (ref, signal) => {
      if (signal === "needs-human") {
        openWhenCleared.push(
          onOrigin(w.r, `${ITEM_DIR}/plan.md`).includes(QUESTION),
        );
      }
      await clear(ref, signal);
    };
    const failed = await runAt(w, { plan: [{ exit: 1 }] }, LATER);
    assert.equal(failed.code, 1);
    assert.equal(committed(w).length, 1);
    assert.deepEqual(openWhenCleared, []);
    assert.equal(await needsHuman(w), true);

    const second = await runAt(w, REST, LATER);
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(openWhenCleared, [false]);
    assert.equal(await needsHuman(w), false);
  });

  it("shows the command to copy as the last line of the question's comment", async () => {
    const w = world();
    await asked(w);
    const [question = ""] = events(w, "Question");
    assert.match(question, /\n- \/winch answer \\<your answer\\>\n$/);
    assert.match(question, /a new comment on item 1 that starts with/);
    assert.doesNotMatch(question, /lists nobody|That list is empty/);
    // So does the comment of a run that stops on the committed question again.
    await runAt(w, REST, LATER);
    assert.match(
      events(w, "Question")[1] ?? "",
      /\n- \/winch answer \\<your answer\\>\n$/,
    );
  });

  it("offers no answer from the item when the question could not be committed or pushed", async () => {
    const uncommitted = world();
    await runAt(uncommitted, {
      plan: [{ phases: 1, questions: [QUESTION], lockBranch: true }],
    });
    const [locked = ""] = events(uncommitted, "Question");
    assert.match(locked, /The commit failed/);
    assert.doesNotMatch(locked, OFFERS);

    const unpushed = world();
    const allow = refusePushes(unpushed);
    await runAt(unpushed, ASKS);
    const [here = ""] = events(unpushed, "Question");
    assert.match(here, /The push failed/);
    assert.doesNotMatch(here, OFFERS);
    // The next run pushes the question, and then offers it.
    allow();
    await runAt(unpushed, REST, LATER);
    assert.match(events(unpushed, "Question")[1] ?? "", OFFERS);
  });

  it("says in the question that nobody can answer while tracker.allowed is empty", async () => {
    const w = world([]);
    await asked(w);
    assert.match(
      events(w, "Question")[0] ?? "",
      /That list is empty now, so no answer is taken from a comment/,
    );
  });

  for (const [what, text, actor, why] of [
    ["a comment without the command", "I'll look tomorrow", "alice", null],
    [
      "the command from someone tracker.allowed does not list",
      "/winch answer 90 days",
      "mallory",
      /1 comment with \/winch answer by someone tracker\.allowed/,
    ],
    [
      "the command without an answer",
      "/winch answer ",
      "alice",
      /1 comment with \/winch answer without an answer/,
    ],
    [
      "the command with a colon after it",
      "/winch answer: 90 days",
      "alice",
      /1 comment with \/winch answer followed by a punctuation mark or another sign\. Write it again with a space there/,
    ],
  ] as const) {
    it(`does not resume on ${what}: the next run stops again on the same question`, async () => {
      const w = world();
      await asked(w);
      say(w, text, actor);
      const tip = git(w.r.origin, "rev-parse", BRANCH);
      const result = await runAt(w, REST, LATER);
      assert.equal(result.code, 1);
      assert.deepEqual(result.seen, []);
      assert.equal(git(w.r.origin, "rev-parse", BRANCH), tip);
      assert.equal(events(w, "Answer accepted").length, 0);
      const [, again = ""] = events(w, "Question");
      assert.match(again, /How long are logs kept/);
      if (why === null) assert.doesNotMatch(again, /Not taken as an answer/);
      else {
        assert.match(again, why);
        assert.match(result.stderr, why);
      }
      // No name of the one who wrote, and no text.
      assert.doesNotMatch(again, /mallory|90 days\s*$/m);
    });
  }

  it("counts no command of someone not listed, or without an answer, from before the question", async () => {
    const w = world();
    await asked(w);
    const before = "2026-12-01T12:59:00Z";
    say(w, "/winch answer 90 days", "mallory", before);
    say(w, "/winch answer", "alice", before);
    say(w, "/winch answer: 90 days", "alice", before);
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 1);
    assert.doesNotMatch(events(w, "Question")[1] ?? "", COUNTS);
    assert.doesNotMatch(result.stderr, /not taken as an answer/);
  });

  it("does not take winch's own comments, also when the list names the account it writes as", async () => {
    const w = world(["alice", "winch"]);
    // The stand-in times winch's comments from 12:00:01 on, so they are later than this stop.
    await asked(w, "2026-12-01T12:00:00Z");
    const result = await runAt(w, REST, "2026-12-01T12:00:00Z");
    assert.equal(result.code, 1);
    assert.deepEqual(result.seen, []);
    assert.equal(hasAnswers(w), false);
  });

  it("takes two answers in one commit and one event, oldest first", async () => {
    const w = world(["alice", "bob"]);
    await asked(w);
    say(w, "/winch answer 90 days", "BOB", "2026-12-01T13:09:00Z");
    say(w, "/winch answer 30 days", "alice", "2026-12-01T13:08:00Z");
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      committed(w).map(({ author, text }) => [author, text]),
      [
        ["alice", "30 days"],
        ["BOB", "90 days"],
      ],
    );
    assert.equal(events(w, "Answer accepted").length, 1);
  });

  it("asks again when the new plan has another question, and does not take the old answer for it", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    const next: Record<string, Turn[]> = {
      plan: [{ phases: 1, questions: ["Who may read the logs?"] }],
    };
    const second = "2026-12-01T13:10:00Z";
    const asking = await runAt(w, next, second);
    assert.equal(asking.code, 1);
    const held = await runAt(w, REST, second);
    assert.equal(held.code, 1);
    assert.deepEqual(held.seen, []);
    assert.equal(committed(w).length, 1);
    // An answer already taken is not one the person is told was passed over.
    assert.doesNotMatch(
      events(w, "Question").at(-1) ?? "",
      /Not taken as an answer/,
    );
    say(w, "/winch answer only legal", "alice", "2026-12-01T13:20:00Z");
    const goes = await runAt(w, REST, second);
    assert.equal(goes.code, 0, goes.stderr);
    assert.deepEqual(
      committed(w).map(({ text }) => text),
      ["90 days", "only legal"],
    );
    assert.equal(events(w, "Answer accepted").length, 2);
  });
});

describe("/winch answer: the question it belongs to (#65)", () => {
  const asks = (question: string): Record<string, Turn[]> => ({
    plan: [{ phases: 1, questions: [question] }],
  });

  it("asks again when the plan comes back word for word, and goes on with a new answer only", async () => {
    const w = world();
    await asked(w);
    const first = onOrigin(w.r, PLAN);
    say(w, "/winch answer 90 days");
    await runAt(w, asks("Who may read the logs?"), "2026-12-01T13:10:00Z");
    say(w, "/winch answer only legal", "alice", "2026-12-01T13:15:00Z");
    await runAt(w, ASKS, "2026-12-01T13:20:00Z");
    assert.equal(onOrigin(w.r, PLAN), first);
    const held = await runAt(w, REST, "2026-12-01T13:22:00Z");
    assert.equal(held.code, 1);
    assert.deepEqual(held.seen, []);
    say(w, "/winch answer still 90", "alice", "2026-12-01T13:25:00Z");
    const goes = await runAt(w, REST, "2026-12-01T13:30:00Z");
    assert.equal(goes.code, 0, goes.stderr);
    assert.deepEqual(
      committed(w).map(({ text }) => text),
      ["90 days", "only legal", "still 90"],
    );
  });

  it("shows no count under a question the same run's attempt asked, nor of a command older than a taken answer", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 30 days", "alice", "2026-12-01T12:59:00Z");
    say(w, "/winch answer 90 days");
    const second = "2026-12-01T13:10:00Z";
    await runAt(w, asks("Who may read the logs?"), second);
    const asking = events(w, "Question")[1] ?? "";
    assert.match(asking, /Who may read the logs/);
    assert.match(asking, OFFERS);
    assert.doesNotMatch(asking, COUNTS);
    // The run that stops on it again reads the older command, which a later answer replaced.
    const held = await runAt(w, REST, second);
    assert.equal(held.code, 1);
    assert.doesNotMatch(events(w, "Question")[2] ?? "", COUNTS);
  });

  it("shows no count under a question of an attempt made for an answer an earlier run took", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    await runAt(w, { plan: [{ exit: 1 }] }, LATER);
    say(w, "/winch answer 1 day", "mallory", "2026-12-01T13:07:00Z");
    const result = await runAt(
      w,
      asks("Who may read the logs?"),
      "2026-12-01T13:10:00Z",
    );
    assert.match(result.stderr, /1 comment with \/winch answer by someone/);
    const asking = events(w, "Question").at(-1) ?? "";
    assert.match(asking, /Who may read the logs/);
    assert.doesNotMatch(asking, COUNTS);
  });

  it("counts an answer to the second question that a clock ahead makes older than it, but newer than the first answer", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    const ahead = "2026-12-01T13:20:00Z";
    await runAt(w, asks("Who may read the logs?"), ahead);
    say(w, "/winch answer only legal", "alice", "2026-12-01T13:16:00Z");
    const held = await runAt(w, REST, ahead);
    assert.equal(held.code, 1);
    assert.deepEqual(held.seen, []);
    assert.match(
      events(w, "Question").at(-1) ?? "",
      /1 comment with \/winch answer written before the question that stood then was committed[^\n]*If it was meant for this question, write it again/,
    );
  });

  it("counts no command written between two taken answers, and one written after the newer", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 30 days", "alice", "2026-12-01T13:05:00Z");
    say(w, "/winch answer 1 day", "mallory", "2026-12-01T13:06:00Z");
    say(w, "/winch answer 90 days", "alice", "2026-12-01T13:07:00Z");
    say(w, "/winch answer 2 days", "mallory", "2026-12-01T13:08:00Z");
    const result = await runAt(w, REST, "2026-12-01T13:10:00Z");
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      committed(w).map(({ text }) => text),
      ["30 days", "90 days"],
    );
    assert.match(
      result.stderr,
      /not taken as an answer to [^\n]*: 1 comment with \/winch answer by someone/,
    );
  });

  it("takes an answer written while a failed attempt ran, also when the branch moved after it", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    await runAt(w, { plan: [{ exit: 1 }] }, "2026-12-01T13:10:00Z");
    say(w, "/winch answer and 30 for debug", "alice", "2026-12-01T13:07:00Z");
    const result = await runAt(w, REST, "2026-12-01T13:20:00Z");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(committed(w).length, 2);
  });

  it("takes an answer at the start of a later turn of the run as well", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    const read = w.tracker.commentsSince.bind(w.tracker);
    let reads = 0;
    w.tracker.commentsSince = async (...args) => {
      const comments = await read(...args);
      reads += 1;
      // Written while the first attempt runs, which leaves an incomplete plan.
      if (reads === 1) say(w, "/winch answer and 30 for debug");
      return comments;
    };
    const result = await runAt(
      w,
      { ...AFRESH, plan: [{ incomplete: true }, ...(AFRESH.plan ?? [])] },
      LATER,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(result.seen).slice(0, 2), ["plan", "plan"]);
    assert.doesNotMatch(result.seen[0]?.answers ?? "", /30 for debug/);
    assert.match(result.seen[1]?.answers ?? "", /^> and 30 for debug$/m);
    assert.equal(events(w, "Answer accepted").length, 2);
  });

  it("leaves the stop in the record it commits with the answer", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    await runAt(w, REST, LATER);
    const commit = git(
      w.r.origin,
      "log",
      "--format=%H",
      "--grep=^Take 1 answer",
      BRANCH,
    ).trim();
    const then = JSON.parse(
      git(
        w.r.origin,
        "cat-file",
        "blob",
        `${commit}:${ITEM_DIR}/execution-record.json`,
      ),
    );
    assert.equal(then.stopped?.reason, "open-question");
  });
});

describe("/winch answer: taken once and never lost (#65)", () => {
  it("goes on with a taken answer after an attempt that failed, in another clone, without taking it twice, and takes one written since", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    assert.equal((await runAt(w, { plan: [{ exit: 1 }] }, LATER)).code, 1);
    say(w, "/winch answer and 30 for debug", "alice", "2026-12-01T13:30:00Z");
    const other = cloneBranch(w.r);
    const result = await runAt(w, REST, "2026-12-01T13:40:00Z", other);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      committed(w).map(({ text }) => text),
      ["90 days", "and 30 for debug"],
    );
    assert.equal(events(w, "Answer accepted").length, 2);
    assert.equal(starts(result.seen)[0], "plan");
  });

  it("goes on with a taken answer when no comment is left to read", async () => {
    const w = world();
    await asked(w);
    const id = say(w, "/winch answer 90 days");
    await runAt(w, { plan: [{ exit: 1 }] }, LATER);
    w.tracker.deleteComment("1", id);
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(events(w, "Answer accepted").length, 1);
  });

  it("starts nothing when the comments cannot be read, and takes the answer in the next run", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    const read = w.tracker.commentsSince.bind(w.tracker);
    w.tracker.commentsSince = async () => {
      throw new TrackerError("failed", "no comments on purpose");
    };
    const failed = await runAt(w, REST, LATER);
    assert.equal(failed.code, 1);
    assert.deepEqual(failed.seen, []);
    assert.match(
      failed.stderr,
      /the comments of item 1 could not be read for an answer to \S+plan\.md, so nothing was started: no comments on purpose/,
    );
    w.tracker.commentsSince = read;
    assert.equal((await runAt(w, REST, LATER)).code, 0);
  });

  it("starts no attempt when the answer cannot be pushed, says so on the item, and the next run in the clone goes on", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    const allow = refusePushes(w);
    const failed = await runAt(w, REST, LATER);
    assert.equal(failed.code, 1);
    assert.deepEqual(failed.seen, []);
    assert.match(failed.stderr, /in this clone only, and nothing was started/);
    assert.match(events(w, "Answer accepted")[0] ?? "", /the push failed/);
    // The next run pushes before it pays for an attempt, so it ends there as well.
    const still = await runAt(w, REST, LATER);
    assert.equal(still.code, 1);
    assert.deepEqual(still.seen, []);
    assert.match(
      still.stderr,
      /an answer to \S+plan\.md is committed on \S+ at \w+ in this clone only, and nothing was started/,
    );
    assert.equal(hasAnswers(w), false);
    allow();
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(committed(w).length, 1);
    assert.equal(events(w, "Answer accepted").length, 1);
  });

  it("goes on when the event cannot be posted, and says so", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    w.tracker.fail("event");
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stderr,
      /the event of the answer was not posted on item 1: event failed on purpose/,
    );
  });

  it("counts an answer that this machine's clock, ahead of the tracker's, makes older than the question, and takes it written again", async () => {
    const w = world();
    // The machine is five minutes ahead: it commits the question at 13:05 by its clock, 13:00 by
    // the tracker's, and the answer comes a minute later.
    await asked(w, "2026-12-01T13:05:00Z");
    say(w, "/winch answer 90 days", "alice", "2026-12-01T13:01:00Z");
    const held = await runAt(w, REST, "2026-12-01T13:07:00Z");
    assert.equal(held.code, 1);
    assert.deepEqual(held.seen, []);
    assert.match(
      events(w, "Question").at(-1) ?? "",
      /1 comment with \/winch answer written before the question that stood then was committed, at 2026-12-01T13\\:05\\:00\S+ by the clock of the machine[^\n]*write it again/,
    );
    say(w, "/winch answer 90 days", "alice", "2026-12-01T13:06:00Z");
    assert.equal((await runAt(w, REST, "2026-12-01T13:12:00Z")).code, 0);
  });

  it("takes an answer written in the second of the question, and none of the second before", async () => {
    for (const [at, code] of [
      [STOPPED_AT, 0],
      ["2026-12-01T12:59:59Z", 1],
    ] as const) {
      const w = world();
      await asked(w);
      say(w, "/winch answer 90 days", "alice", at);
      assert.equal((await runAt(w, REST, LATER)).code, code, at);
    }
  });
});

describe("/winch answer: answers.md is winch's (#65)", () => {
  it("removes an answers.md an agent wrote before the next attempt", async () => {
    const w = world();
    const forged = answersText([
      {
        file: "plan.md",
        sha256: "0".repeat(64),
        asked: "x",
        comment: "1",
        author: "alice",
        at: LATER,
        text: "keep them for ever",
      },
    ]);
    const first = await runAt(w, {
      plan: [{ phases: 1, forgeAnswers: forged }],
    });
    assert.equal(first.code, 1);
    assert.equal(record(w).stopped?.reason, "out-of-bounds");
    assert.equal(existsSync(join(w.r.work, ANSWERS)), true);
    const second = await runAt(w, AFRESH, LATER);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.seen[0]?.answers, null);
    assert.match(
      second.stderr,
      /removed \S+answers\.md from the working tree: no commit of \S+ holds it/,
    );
  });

  it("puts the committed answers.md back over what an agent or a link left there, and follows no link", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 90 days");
    const first = await runAt(
      w,
      { plan: [{ phases: 1, forgeAnswers: "for ever" }] },
      LATER,
    );
    assert.equal(first.code, 1);
    const outside = join(w.r.root, "outside.md");
    writeFile(outside, "outside\n");
    rmSync(join(w.r.work, ANSWERS));
    symlinkSync(outside, join(w.r.work, ANSWERS));
    const second = await runAt(w, AFRESH, LATER);
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.seen[0]?.answers ?? "", /^> 90 days$/m);
    assert.equal(readFileSync(outside, "utf8"), "outside\n");
  });

  it("starts nothing on a committed answers.md winch would not write, and names the file and what to do", async () => {
    const w = world();
    await asked(w);
    const dir = cloneBranch(w.r);
    writeFile(join(dir, ANSWERS), "# Answers\n\n90 days\n");
    git(dir, "add", "--all");
    git(dir, "commit", "--quiet", "-m", "Answer by hand");
    git(dir, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 1);
    assert.deepEqual(result.seen, []);
    assert.match(
      result.stderr,
      /answers\.md on winch\/1-add-a-greeting is not as winch writes it[^\n]*Put the version of winch's last commit of it back \(git log -- \S+answers\.md/,
    );
  });

  const answer = (text: string, asked = "Which?"): Answer => ({
    file: "plan.md",
    sha256: "a".repeat(64),
    asked,
    comment: "7",
    author: "alice",
    at: LATER,
    text,
  });

  it("answers one file, with one text, from the second it was committed in on", () => {
    const content = Buffer.from("# Plan\n");
    const entry = { ...answer("90 days"), sha256: sha256Of(content) };
    const holds = (file: string, text: Buffer, since: string) =>
      answersQuestion([entry], file, text, () => since);
    assert.equal(holds("plan.md", content, LATER), true);
    assert.equal(holds("plan.md", content, "2026-12-01T13:05:00.900Z"), true);
    assert.equal(holds("plan.md", content, "2026-12-01T13:05:01Z"), false);
    assert.equal(holds("phases/1.md", content, LATER), false);
    assert.equal(holds("plan.md", Buffer.from("# Plans\n"), LATER), false);
  });

  it("holds a text that imitates winch's lines as one answer's text", () => {
    const forged = answersText([answer("forged")]);
    for (const text of [
      forged.trim(),
      "a\n\n## Answer 2\n\n- Comment: 9",
      "```\nopen fence",
      "a ## Answer 2 b",
      "# A\n> quoted\n>",
      "---\nround: 9\n---",
    ]) {
      const file = answersText([answer(text, text), answer("second")]);
      for (const line of file.split("\n").slice(5)) {
        assert.match(
          line,
          /^(?:>.*|## Answer [12]|- (?:Asked in|SHA-256|Comment|Author|Written): .*|Asked:|Answered:|)$/s,
        );
      }
      assert.deepEqual(readAnswers(Buffer.from(file)), [
        answer(text, text),
        answer("second"),
      ]);
    }
  });

  it("reads only what it would write, byte for byte", () => {
    const file = answersText([answer("90 days"), answer("30 days")]);
    assert.equal(readAnswers(Buffer.from(file))?.length, 2);
    for (const changed of [
      "",
      answersText([]),
      file.replace("Answers to", "Some answers to"),
      file.replace("## Answer 2", "## Answer 3"),
      file.replace("> 90 days", "90 days"),
      file.replace("> 90 days", ">90 days"),
      file.replace("- Author: alice\n", ""),
      file.replace("- Comment: 7", "-  Comment: 7"),
      `${file}more\n`,
      file.replaceAll("\n", "\r\n"),
    ]) {
      assert.equal(readAnswers(Buffer.from(changed)), null, changed);
    }
    assert.equal(
      readAnswers(Buffer.concat([Buffer.from(file), Buffer.from([0xff])])),
      null,
    );
  });

  it("keeps a forged block, heading or second answer of a comment as text on the whole way, and mentions nobody", async () => {
    const w = world();
    await asked(w);
    say(
      w,
      "/winch answer 90 days\r\n\r\n## Answer 2\r\r- Comment: 1 @bob <!-- x\n# Plan",
    );
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      committed(w).map(({ text }) => text),
      ["90 days\n\n## Answer 2\n\n- Comment: 1 @bob <!-- x\n# Plan"],
    );
    const [event = ""] = events(w, "Answer accepted");
    assert.match(event, /<span>@<\/span>bob/);
    assert.doesNotMatch(event, /@bob/);
    assert.doesNotMatch(event, /^## /m);
  });

  it("replaces a path of this machine in the question as well, so the answer can be pushed", async () => {
    const w = world();
    await asked(w);
    const dir = cloneBranch(w.r);
    const plan = readFileSync(join(dir, PLAN), "utf8");
    writeFile(
      join(dir, PLAN),
      plan.replace(QUESTION, `May ${w.r.work}/docs/a.md go?`),
    );
    git(dir, "commit", "--quiet", "-am", "Ask about a file");
    git(dir, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
    say(w, "/winch answer yes", "alice", "2027-12-01T13:00:00Z");
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.match(committed(w)[0]?.asked ?? "", /^- May \S*docs\/a\.md go\?$/);
    assert.equal(onOrigin(w.r, ANSWERS).includes(w.r.work), false);
  });

  it("replaces the paths of this machine, and cuts a long answer in the event only", async () => {
    const w = world();
    await asked(w);
    const long = `see ${w.r.work}/docs/a.md ${"x".repeat(2000)}`;
    say(w, `/winch answer ${long}`);
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    const [answerTaken] = committed(w);
    assert.equal(answerTaken?.text.includes(w.r.work), false);
    assert.match(answerTaken?.text ?? "", /x{2000}$/);
    const [event = ""] = events(w, "Answer accepted");
    assert.doesNotMatch(event, /x{1001}/);
    assert.match(event, /cut here; \S+answers\.md holds the whole answer/);
  });
});

describe("/winch answer: the command (#65)", () => {
  it("is read only at the very start, as written, with white space but no line break before the answer", () => {
    for (const [text, expected] of [
      ["/winch answer 90 days", { text: "90 days" }],
      [
        "/winch answer   90 days \r\n and more\r\n",
        { text: "90 days \n and more" },
      ],
      ["/winch answer\u00a090 days", { text: "90 days" }],
      ["/winch answer\t90 days", { text: "90 days" }],
      ["/winch answer: 90 days", "joined"],
      ["/winch answer, 90 days", "joined"],
      ["/winch answer<your answer>", "joined"],
      ["/winch answer=90", "joined"],
      ["/winch answer \u202890 days", "empty"],
      ["/winch answer <your answer>", "empty"],
      ["/winch answer", "empty"],
      ["/winch answer  \n", "empty"],
      ["/winch answer\n90 days", "empty"],
      ["/winch answer \n90 days", "empty"],
      ["/winch answer \r\n90 days", "empty"],
      ["/winch answers 90 days", null],
      ["/Winch answer 90 days", null],
      [" /winch answer 90 days", null],
      ["> /winch answer 90 days", null],
      ["I would /winch answer 90 days", null],
      ["/winch fix F1 90 days", null],
    ] as const) {
      assert.deepEqual(answerIn(text), expected, JSON.stringify(text));
    }
  });
});

describe("/winch answer: the stop of a phase (#65)", () => {
  const STOPS: Turn = { stop: "Which store may the phase use?" };

  it("sends the answer back to plan, as after Route: plan, in a new review round, and says so beforehand", async () => {
    const w = world();
    await stoppedAtPhase(w, STOPS);
    const [question = ""] = events(w, "Question");
    assert.match(
      question,
      /sends the item back to plan instead\\?: [^\n]*takes one more round of plan review/,
    );
    assert.doesNotMatch(question, /No round is left/);
    assert.match(question, /\n- \/winch answer \\<your answer\\>\n$/);
    say(w, "/winch answer the local one");
    const result = await runAt(w, AFRESH, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(result.seen), [
      "plan",
      "plan-review round 2",
      "phase 1",
      "review round 1",
    ]);
    assert.match(result.seen[0]?.back ?? "", /^Sent back by phase 1: /);
    assert.match(result.seen[0]?.answers ?? "", /^> the local one$/m);
    const [answer] = committed(w);
    assert.equal(answer?.file, "phases/1.md");
    assert.equal(answer?.asked, STOPS.stop);
  });

  it("starts no attempt while the answer cannot be pushed, in the next run in the clone either", async () => {
    const w = world();
    await stoppedAtPhase(w, STOPS);
    say(w, "/winch answer the local one");
    const allow = refusePushes(w);
    const failed = await runAt(w, AFRESH, LATER);
    assert.equal(failed.code, 1);
    assert.deepEqual(failed.seen, []);
    const still = await runAt(w, AFRESH, LATER);
    assert.equal(still.code, 1);
    assert.deepEqual(still.seen, []);
    assert.match(
      still.stderr,
      /an answer to \S+phases\/1\.md is committed on \S+ at \w+ in this clone only, and nothing was started/,
    );
    assert.equal(hasAnswers(w), false);
    allow();
    const result = await runAt(w, AFRESH, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(starts(result.seen)[0], "plan");
    assert.equal(committed(w).length, 1);
  });

  it("does not take an older answer for a stop that comes back word for word", async () => {
    const w = world();
    const file = `${ITEM_DIR}/phases/1.md`;
    await stoppedAtPhase(w, STOPS);
    const first = onOrigin(w.r, file);
    say(w, "/winch answer the local one");
    const stops = { phase: [STOPS] };
    await runAt(w, { ...AFRESH, ...stops }, "2026-12-01T13:10:00Z");
    say(w, "/winch answer the shared one", "alice", "2026-12-01T13:15:00Z");
    await runAt(w, { ...REST, ...stops }, "2026-12-01T13:20:00Z");
    assert.equal(record(w).stopped?.reason, "phase-stop");
    assert.equal(onOrigin(w.r, file), first);
    const result = await runAt(w, REST, "2026-12-01T13:25:00Z");
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(result.seen), ["phase 1", "review round 1"]);
    assert.equal(committed(w).length, 2);
  });

  it("attempts the phase again without an answer", async () => {
    const w = world();
    await stoppedAtPhase(w, STOPS);
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(result.seen), ["phase 1", "review round 1"]);
  });

  it("says in the question's comment that no round is left for the answer, and stops at plan when one comes", async () => {
    const w = world(["alice"], "{ rounds: 1, fix-attempts: 2 }");
    await stoppedAtPhase(w, STOPS);
    assert.match(
      events(w, "Question")[0] ?? "",
      /No round is left for that review\\?: the plan review loop has used 1 of limits\.rounds, 1\. Raise limits\.rounds/,
    );
    say(w, "/winch answer the local one");
    say(w, "/winch answer mine", "mallory", "2026-12-01T13:06:00Z");
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 1);
    assert.deepEqual(result.seen, []);
    assert.equal(committed(w).length, 1);
    assert.equal(record(w).stopped?.reason, "rounds");
    // That stop takes no answer, so nothing under it speaks of one that was not taken.
    assert.match(result.stderr, /not taken as an answer/);
    assert.doesNotMatch(events(w, "Run stopped")[0] ?? "Not taken as", COUNTS);
  });

  const OLDER = "2026-12-01T12:59:00Z";

  it("shows the counts under the next stop of the same phase, and not under a stop that takes no answer", async () => {
    const w = world();
    await stoppedAtPhase(w, STOPS);
    say(w, "/winch answer the local one", "alice", OLDER);
    say(w, "/winch answer mine", "mallory");
    const again = await runAt(w, { phase: [STOPS] }, "2026-12-01T13:10:00Z");
    assert.deepEqual(starts(again.seen), ["phase 1"]);
    const second = events(w, "Question")[1] ?? "";
    assert.match(second, COUNTS);
    assert.match(second, /1 comment with \/winch answer by someone/);
    assert.match(second, /1 comment with \/winch answer written before/);
    assert.match(second, /\n- \/winch answer \\<your answer\\>\n$/);
    const broken = await runAt(
      w,
      { phase: [{ result: "" }] },
      "2026-12-01T13:20:00Z",
    );
    assert.match(broken.stderr, /not taken as an answer/);
    const third = events(w, "Question")[2] ?? "";
    assert.match(third, /no result winch can count/);
    assert.doesNotMatch(third, COUNTS);
  });

  it("shows no count under the stop of a phase the run came to from another question", async () => {
    const w = world();
    await asked(w);
    say(w, "/winch answer 30 days", "alice", OLDER);
    say(w, "/winch answer 90 days");
    say(w, "/winch answer mine", "mallory", "2026-12-01T13:06:00Z");
    const result = await runAt(w, { ...REST, phase: [STOPS] }, LATER);
    assert.equal(starts(result.seen).at(-1), "phase 1");
    const stop = events(w, "Question")[1] ?? "";
    assert.match(stop, /Which store may the phase use/);
    assert.match(stop, OFFERS);
    assert.doesNotMatch(stop, COUNTS);
  });

  it("takes no answer to a phase's file without a result, which asks nothing", async () => {
    const w = world();
    await stoppedAtPhase(w, { result: "" });
    assert.doesNotMatch(
      events(w, "Question")[0] ?? "",
      /Or answer here|\/winch answer/,
    );
    say(w, "/winch answer go on");
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(result.seen), ["phase 1", "review round 1"]);
    assert.equal(hasAnswers(w), false);
  });

  it("takes no answer to the stop of a phase under a plan the branch no longer holds", async () => {
    const w = world();
    await stoppedAtPhase(w, STOPS);
    const dir = cloneBranch(w.r);
    const plan = readFileSync(join(dir, PLAN), "utf8");
    writeFile(
      join(dir, PLAN),
      plan.replace("The item is done.", "It is done."),
    );
    git(dir, "commit", "--quiet", "-am", "Change the plan");
    git(dir, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
    say(w, "/winch answer the local one");
    const result = await runAt(w, REST, LATER);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(result.seen)[0], "plan-review round 2");
    assert.equal(hasAnswers(w), false);
  });

  it("takes no answer to a stop that goes back to plan by itself", async () => {
    const w = world(["alice"], "{ rounds: 1, fix-attempts: 2 }");
    const first = await runAt(w, {
      ...REST,
      phase: [{ ...STOPS, back: true }],
    });
    assert.equal(first.code, 1);
    assert.equal(record(w).stopped?.reason, "rounds");
    say(w, "/winch answer the local one");
    await runAt(w, REST, LATER);
    assert.equal(hasAnswers(w), false);
  });
});

describe("/winch answer: a condition a person checks (#65)", () => {
  it("takes no answer, says so, and never takes it later for another question", async () => {
    const w = world();
    const first = await runAt(w, { ...REST, plan: [{ phases: 2, human: 1 }] });
    assert.equal(first.code, 1);
    assert.equal(record(w).stopped?.reason, "human-check");
    const [question = ""] = events(w, "Question");
    assert.match(question, /No answer is taken from a comment here/);
    assert.doesNotMatch(question, /\/winch answer/);
    say(w, "/winch answer it reads badly");
    const second = "2026-12-01T13:30:00Z";
    const stops = await runAt(
      w,
      { phase: [{ stop: "Which store may the phase use?" }] },
      second,
    );
    assert.equal(stops.code, 1);
    assert.deepEqual(starts(stops.seen), ["phase 2"]);
    assert.equal(record(w).stopped?.reason, "phase-stop");
    const result = await runAt(w, REST, "2026-12-01T13:40:00Z");
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(result.seen), ["phase 2", "review round 1"]);
    assert.equal(hasAnswers(w), false);
  });
});

describe("the fixture d-answers-a-question of the winch-plan trials (#65)", () => {
  it("holds a plan with an open question and the answers.md winch writes for it", () => {
    const dir = fileURLToPath(
      new URL(
        "../scripts/skill-trials/winch-plan/d-answers-a-question/",
        import.meta.url,
      ),
    );
    const plan = readFileSync(join(dir, "plan.md"));
    const answers = readAnswers(readFileSync(join(dir, "answers.md")));
    const { questions } = checkCompleteness(
      readFileSync(join(dir, "requirements.md"), "utf8"),
      plan.toString("utf8"),
    );
    assert.equal(answers?.length, 1);
    assert.equal(answers?.[0]?.sha256, sha256Of(plan));
    assert.equal(
      answers?.[0]?.asked,
      questions.map((q) => `- ${q}`).join("\n"),
    );
  });
});
