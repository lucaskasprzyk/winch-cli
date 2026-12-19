// The graph `winch run` walks, as a table: for each station, what runs it, and what tells from
// the item's committed files and its execution record that it is done and where the run goes
// next. A later item that builds a station changes its row, not the walk.
// docs/architecture.md, "Where the run is", has the same table in prose.

import { sha256Of } from "./answers.ts";
import { type Limits, roundRefusal } from "./limits.ts";
import type { ExecutionRecord, ReviewLoop } from "./record.ts";
import { pendingRuns, REQUEST_FILE, RESULT_FILE } from "./review-run.ts";
import type { ArtifactFacts, Verdict } from "./steps.ts";

export type StationName =
  | "take"
  | "plan"
  | "plan-review"
  | "phase"
  | "pull-request"
  | "review"
  | "fix";

/** The stations in the order of the graph. */
export const STATION_NAMES: readonly StationName[] = [
  "take",
  "plan",
  "plan-review",
  "phase",
  "pull-request",
  "review",
  "fix",
];

/** What the run knows of the item, all of it from the item branch. */
export interface ItemView {
  /** The record winch goes on from (docs/architecture.md, "Execution record"). */
  record: ExecutionRecord;
  limits: Limits;
  /**
   * A file of the item folder as the commit the item branch is at holds it; null when it holds
   * none. A file only the working tree holds is the trace of an interrupted step, never proof
   * of a finished one, so it is not read.
   */
  committed: (name: string) => Buffer | null;
  /**
   * What the step's reader says about its committed artifact (for a step whose artifact names a
   * phase, the artifact of that phase); null when no commit holds the artifact, or when the step
   * is not registered or has no reader.
   */
  facts: (step: string, phase?: number) => ArtifactFacts | null;
  /**
   * On CI with a binding review (`reviewer.weight.ci: binding`, #67), the pull request's head and
   * the verdict the reviewer's identity gave that head on the pull request, read from the host;
   * null when the review is advisory or the record holds no pull request. A binding run takes
   * the verdict from here, never from `review.md`. Left out, the review is advisory.
   */
  binding?: BindingView | null;
  /**
   * Whether the committed `answers.md` answers the question of this file, relative to the item
   * folder, as it was last committed (#65); left out, nothing is answered.
   */
  answered?(file: string): boolean;
  /**
   * Whether the committed `fix-orders.md` holds a person's order for this code review round
   * (#69): the fix of that round and the review after it go beyond `limits.rounds`. Left out,
   * nothing is ordered.
   */
  ordered?(round: number): boolean;
}

/** What the run read from the pull request for a binding review. */
export interface BindingView {
  /** The commit the pull request's branch is at. */
  head: string;
  /** The commit the run goes on from: the tip of the item branch winch fetched. */
  tip: string;
  /** The verdict of the reviewer's identity for `head`; null when it gave none that stands. */
  verdict: Verdict | null;
  /**
   * Why `head` is not what the committed `review.md` judged (`codeMoved()` in `src/binding.ts`,
   * the guard's own test), so that `winch publish-review` refuses it; null when it is, or when
   * no commit holds a review.
   */
  moved: string | null;
  /**
   * The verdict of the committed `review.md` and the commit it judged, from winch's block; left
   * out when no commit holds a review with both. The run reads the earlier verdicts of the
   * pull request from it only when the walk waits for publishing (#76).
   */
  judged?: { verdict: Verdict; commit: string };
}

/** A station the run is at, with the phase and the round its step gets. */
export interface Position {
  station: StationName;
  phase: number | null;
  round: number | null;
  /** The review loop whose round `round` the attempt starts, unless the record holds it. */
  opens: ReviewLoop | null;
  /** For a plan written again because a phase's `## Stop` sent the run back: that phase. */
  back: number | null;
}

/**
 * A stop the walk itself finds: a check that refuses what would come next, or a question in a
 * committed plan.
 */
export interface WalkStop {
  kind: "question" | "run-stopped";
  reason: string;
  step: string;
  round: number | null;
  /** For a person: what refused. */
  why: string;
  /** For a person: what makes the cause go away. */
  resume: string;
  /**
   * For the stop on the round limit of the code review: the findings of its last round that are
   * open, for the command a person copies to order one more round (#69).
   */
  open?: number[];
}

export type Where =
  | { at: Position }
  | { stop: WalkStop }
  /** The run is done; the sentence says why. */
  | { end: string }
  /**
   * The run cannot go on until something outside it happens, which no person needs to be asked
   * for: a binding verdict that is not published yet (#67); the sentence says what. `unpublished`:
   * the wait is for the verdict of the committed `review.md`, which `winch publish-review`
   * publishes; the run then asks the host whether it stood on an earlier commit (#76), and only
   * then, so that no other way out depends on that read.
   */
  | { wait: string; unpublished?: true }
  /** The run cannot go on, and no person's answer on the item changes that; the sentence says why. */
  | { fail: string };

/** A station's answer: the run is here, or it goes on to the next station, or stops, or ends. */
type Judgement = Where | { next: StationName };

export interface Station {
  name: StationName;
  /** A step started in an agent process, or an action of winch without a model. */
  runs: { step: string } | { action: string };
  judge: (view: ItemView) => Judgement;
  /**
   * Whether an attempt of the station's step that completed with these facts ends the run, and
   * why; read from what the attempt left, committed or not.
   */
  ends?: (facts: ArtifactFacts, at: Position) => string | null;
  /**
   * With a binding review, what a completed attempt of the station's step waits for, which ends
   * this run without calling it done: its verdict counts only once it is published on the pull
   * request (#67).
   */
  waits?: (facts: ArtifactFacts, at: Position) => string | null;
}

/** The round limit's stop, which names the step it refused and the round it would have had. */
const ROUND_STOP = "rounds";
const ROUND_RESUME =
  "Raise limits.rounds in .winch/setup.yaml on the default branch, if the item may have another round.";

function roundStop(
  step: string,
  round: number,
  why: string,
  open?: number[],
): Judgement {
  return {
    stop: {
      kind: "run-stopped",
      reason: ROUND_STOP,
      step,
      round,
      why,
      resume:
        open === undefined
          ? ROUND_RESUME
          : `${ROUND_RESUME} Or order one more round on the pull request with a /winch fix comment: the stop wrote the command there.`,
      ...(open === undefined ? {} : { open }),
    },
  };
}

/**
 * The round limit of the code review loop, which a person's order for its last round lets one
 * round through (#69): the fix of that round, and the review after it. The order does not raise
 * the limit, so the next request for changes stops the run again.
 */
function codeRoundRefusal(view: ItemView): string | null {
  const used = view.record.rounds.codeReview.length;
  if (view.ordered?.(used) === true) return null;
  return roundRefusal(view.record, view.limits, "codeReview");
}

/** The `stopped.reason` of a phase whose `## Stop` asks a person. */
export const PHASE_STOP = "phase-stop";

/** The `stopped.reason` after a committed phase with a condition a person checks. */
export const HUMAN_STOP = "human-check";

/** The `stopped.reason` of a plan with open questions, as `winch step plan` writes it. */
export const QUESTION_STOP = "open-question";

/** What a person with a clone does about a question; the stop adds how to answer on the item. */
export function questionResume(artifact: string): string {
  return `Answer the questions in ${artifact} on the item branch: write the decisions into it, leave "none" under "## Open questions", and commit and push it.`;
}

function here(
  station: StationName,
  extra: Partial<Omit<Position, "station">> = {},
): Judgement {
  return {
    at: {
      station,
      phase: extra.phase ?? null,
      round: extra.round ?? null,
      opens: extra.opens ?? null,
      back: extra.back ?? null,
    },
  };
}

/** The SHA-256 of the committed plan, or null when no commit holds one. */
function planSha(view: ItemView): string | null {
  const plan = view.committed("plan.md");
  return plan === null ? null : sha256Of(plan);
}

/** The first phase the record does not hold as done (with its commit). */
export function firstUndone(record: ExecutionRecord): number {
  let phase = 1;
  while (
    record.phases.some(
      (entry) => entry.phase === phase && entry.commit !== null,
    )
  ) {
    phase += 1;
  }
  return phase;
}

/**
 * The phase whose committed file sends the run back to `plan`: the first phase not done, when
 * its file's `## Stop` routes to `plan`, or a person answered that stop, and winch's block names
 * the plan the branch holds now. A plan written again has another SHA-256, so the same file sends
 * nothing back any more.
 */
export function sentBack(view: ItemView): number | null {
  const phase = firstUndone(view.record);
  const facts = view.facts("phase", phase);
  const plan = planSha(view);
  const back =
    facts?.back === true || view.answered?.(`phases/${phase}.md`) === true;
  return back && plan !== null && facts?.planSha256 === plan ? phase : null;
}

/** The plan review's facts when it reviewed the committed plan; null otherwise. */
function reviewOfPlan(view: ItemView): ArtifactFacts | null {
  const plan = planSha(view);
  const facts = view.facts("plan-review");
  return facts !== null && plan !== null && facts.planSha256 === plan
    ? facts
    : null;
}

/**
 * Whether the plan the item branch holds now is admitted: the record's admission names its
 * SHA-256, and the committed `plan-review.md` approves that plan in the round the admission
 * names, as the commit that wrote the admission holds it. An admission whose review is not
 * committed (a commit that failed after the record was written) admits nothing. No phase starts
 * without it: the row of `plan-review` is the only way on to `phase`.
 */
export function admitted(view: ItemView): boolean {
  const plan = planSha(view);
  const admission = view.record.admission;
  if (plan === null || admission === null || admission.planSha256 !== plan) {
    return false;
  }
  if (admission.way !== "review") return false;
  const review = reviewOfPlan(view);
  return review?.verdict === "approve" && review.round === admission.round;
}

/**
 * The round a review starts in: round 1 in an empty loop; the loop's last round again when no
 * commit holds that round's result yet (an interrupted or failed review is the same round) or
 * the committed result of that round has no verdict; else a new round, which the round limit
 * may refuse.
 */
function reviewRound(
  view: ItemView,
  loop: ReviewLoop,
  station: StationName,
  result: ArtifactFacts | null,
): Judgement {
  const used = view.record.rounds[loop].length;
  const behind = (result?.round ?? 0) < used;
  const undecided = result?.round === used && result.verdict === undefined;
  if (used > 0 && (behind || undecided)) {
    return here(station, { round: used, opens: loop });
  }
  const refusal =
    loop === "codeReview"
      ? codeRoundRefusal(view)
      : roundRefusal(view.record, view.limits, loop);
  if (refusal !== null) {
    return roundStop(station, used + 1, refusal);
  }
  return here(station, { round: used + 1, opens: loop });
}

export const STATIONS: Readonly<Record<StationName, Station>> = {
  take: {
    name: "take",
    runs: { action: "take" },
    judge: (view) =>
      view.committed("requirements.md") === null
        ? here("take")
        : { next: "plan" },
  },
  plan: {
    name: "plan",
    runs: { step: "plan" },
    judge: (view) => {
      const used = view.record.rounds.planReview.length;
      const again = here("plan", used === 0 ? {} : { round: used });
      if (view.committed("plan.md") === null) return again;
      const plan = view.facts("plan");
      if (plan?.questions !== undefined && plan.questions.length > 0) {
        // The plan is written again with the answer, and the question is open until then.
        if (view.answered?.("plan.md")) return again;
        // Without an answer a later run stops again, without an attempt, until the plan on the
        // branch holds no question.
        return {
          stop: {
            kind: "question",
            reason: QUESTION_STOP,
            step: "plan",
            round: used === 0 ? null : used,
            why: [
              "plan.md has open questions, which a person must answer:",
              ...plan.questions.map((question) => `- ${question}`),
            ].join("\n"),
            resume: questionResume("plan.md"),
          },
        };
      }
      if (plan?.complete === false) return again;
      // A phase found that this plan cannot be carried out as it stands: the plan is written
      // again, and like any new plan it is reviewed in a new round before any further phase, so
      // without a round left for that review it is not written.
      const back = sentBack(view);
      if (back !== null) {
        const refusal = roundRefusal(view.record, view.limits, "planReview");
        if (refusal !== null) return roundStop("plan", used, refusal);
        return here("plan", { back });
      }
      // The plan answers a request for changes of the loop's last round only, in that round; a
      // review of another round (one a person committed, say) is the plan review's to redo.
      const review = reviewOfPlan(view);
      if (
        review?.verdict !== "request-changes" ||
        used === 0 ||
        review.round !== used
      ) {
        return { next: "plan-review" };
      }
      // The loop ends on a review, so without a round left after it the plan is not written again.
      const refusal = roundRefusal(view.record, view.limits, "planReview");
      if (refusal !== null) {
        return roundStop("plan", used, refusal);
      }
      return here("plan", { round: used });
    },
  },
  "plan-review": {
    name: "plan-review",
    runs: { step: "plan-review" },
    // The approving review commits the admission with it (#40), so the plan is admitted or the
    // review is done again.
    judge: (view) =>
      admitted(view)
        ? { next: "phase" }
        : reviewRound(
            view,
            "planReview",
            "plan-review",
            view.facts("plan-review"),
          ),
  },
  phase: {
    name: "phase",
    runs: { step: "phase" },
    judge: (view) => {
      const count = view.facts("plan")?.phases;
      if (count === undefined) {
        return {
          fail: "the plan's reader does not say how many phases the plan has",
        };
      }
      if (!Number.isInteger(count) || count < 1) {
        return {
          fail: `the plan gives ${count} as its number of phases, and a run needs a whole number of at least 1`,
        };
      }
      const phase = firstUndone(view.record);
      if (phase > count) return { next: "pull-request" };
      return here("phase", { phase });
    },
  },
  "pull-request": {
    name: "pull-request",
    runs: { action: "pull-request" },
    judge: (view) =>
      view.record.pullRequest === null
        ? here("pull-request")
        : { next: "review" },
  },
  review: {
    name: "review",
    runs: { step: "review" },
    // An approve ends the run from the attempt itself: #45 commits nothing after it.
    ends: (facts, at) =>
      facts.verdict === "approve"
        ? `the review of round ${at.round} approved`
        : null,
    waits: (facts, at) =>
      facts.verdict === undefined
        ? null
        : `review round ${at.round} says ${facts.verdict} in review.md, which counts once winch publish-review publishes it as a native review of the pull request`,
    judge: (view) => {
      const used = view.record.rounds.codeReview.length;
      // Runs the round asked for come before any verdict and any further attempt (#75).
      const pending = pendingRuns(
        view.committed(REQUEST_FILE),
        view.committed(RESULT_FILE),
        used,
      );
      if (pending !== null) return { wait: pending };
      const result = view.facts("review");
      const ofRound = used > 0 && result?.round === used ? result : null;
      if (view.binding != null) return bindingJudge(view, view.binding);
      if (ofRound?.verdict === "approve") {
        return { end: `the review of round ${used} approved` };
      }
      if (ofRound?.verdict === "request-changes" && ofRound.answered !== true) {
        // The loop ends on a review: no fix without a round left for the review after it.
        const refusal = codeRoundRefusal(view);
        if (refusal !== null) {
          return roundStop("fix", used, refusal, ofRound.open ?? []);
        }
        return { next: "fix" };
      }
      return reviewRound(view, "codeReview", "review", result);
    },
  },
  fix: {
    name: "fix",
    runs: { step: "fix" },
    judge: (view) =>
      here("fix", { round: view.record.rounds.codeReview.length }),
  },
};

/**
 * The row of `review` with a binding review (#67): the verdict is the one the reviewer's
 * identity gave the pull request's head, and counts only when that head is the commit the run
 * goes on from; `review.md` only says which findings the fix answers. A committed verdict whose
 * head `winch publish-review` would refuse is never waited for: the head is reviewed in a new
 * round, which the round limit may refuse.
 */
function bindingJudge(view: ItemView, binding: BindingView): Judgement {
  const used = view.record.rounds.codeReview.length;
  const result = view.facts("review");
  const ofRound = used > 0 && result?.round === used ? result : null;
  if (binding.head !== binding.tip) {
    return {
      wait: `the pull request's head is ${binding.head}, and the item branch the run goes on from is at ${binding.tip}; a verdict counts only for the commit the run goes on from, so the run goes on once the pull request shows it`,
    };
  }
  if (binding.verdict === "approve") {
    return {
      end: `the binding review approved ${binding.head} on the pull request`,
    };
  }
  const unpublished = (what: string): Judgement => ({
    wait: `review.md of round ${used} says ${what}, and the pull request holds no native review of its head ${binding.head} that says so; winch publish-review publishes it`,
    unpublished: true as const,
  });
  const newRound = () => reviewRound(view, "codeReview", "review", result);
  if (ofRound?.verdict === "request-changes" && ofRound.answered !== true) {
    if (binding.verdict !== "request-changes") {
      return binding.moved === null
        ? unpublished("request-changes")
        : newRound();
    }
    const refusal = codeRoundRefusal(view);
    if (refusal !== null) {
      return roundStop("fix", used, refusal, ofRound.open ?? []);
    }
    return { next: "fix" };
  }
  // winch never commits an approve; one a commit holds is not published either.
  if (ofRound?.verdict === "approve") {
    return binding.moved === null ? unpublished("approve") : newRound();
  }
  return newRound();
}

/** Walks the graph from `take` to the first station that is not done, a stop or the end. */
export function locate(view: ItemView): Where {
  let name: StationName = "take";
  // The graph has loops, but each judgement reads only what is committed, so a walk that
  // passes more stations than a full lap would be a fault in the table, not a long run.
  for (let passed = 0; passed <= STATION_NAMES.length * 2; passed += 1) {
    const judgement: Judgement = STATIONS[name].judge(view);
    if (!("next" in judgement)) return judgement;
    name = judgement.next;
  }
  throw new Error(`the walk of the stations does not end (last at ${name})`);
}
