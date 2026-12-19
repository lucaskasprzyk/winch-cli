// `winch run <item-ref>`: the steps of one item one after another, each attempt through the
// code `winch step` runs, until the run is done, stops for a person, or fails with a cause.
// Where the run is comes from the item branch alone (src/stations.ts), so a run that is started
// again goes on from the last commit.

import { isUtf8 } from "node:buffer";
import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  ANSWERS_FILE,
  type Answer,
  answerEvent,
  answersQuestion,
  answersText,
  answersTo,
  DESCRIPTION_FILE,
  descriptionQuestion,
  holdsKeep,
  onlyKeep,
  type Question,
  sha256Of,
  untakenLines,
} from "./answers.ts";
import {
  codeMoved,
  defaultBranch,
  judgedBy,
  pullRequestRefusal,
} from "./binding.ts";
import { readBlock } from "./block.ts";
import { placeFromEnv } from "./check.ts";
import { humanConditions } from "./completeness.ts";
import { DESCRIPTION_STOP, quoted } from "./description-change.ts";
import {
  ALL_COMMENTS,
  changedDescription,
  committedAnswers,
  descriptionKept,
  editedSince,
} from "./description-taken.ts";
import { readOwnFile, writeOwnFile } from "./files.ts";
import {
  commentsInput,
  FIX_ORDERS_FILE,
  type FixOrder,
  fixCommandIn,
  fixOrdersText,
  orderInput,
  orderOf,
  orderRefusal,
  readFixOrders,
  refusalContent,
  takenOrder,
} from "./fix-order.ts";
import { fileAt, gitOrFail, runGit } from "./git.ts";
import {
  STATION_MINUTES,
  TOKEN_END_VARIABLE,
  TOKEN_NAMES,
  TOKEN_RESERVE_MINUTES,
  TOKEN_STOP,
  TokenWatch,
} from "./github/token.ts";
import type { HandedFiles } from "./inputs.ts";
import {
  BUDGET_STOP,
  fixAttemptRefusal,
  fixRoundRefusal,
  type Limits,
} from "./limits.ts";
import { relativeContent } from "./machine-paths.ts";
import { mergedBefore, mergedInto, mergedText, settleMerge } from "./merge.ts";
import { writeJobSummary } from "./metrics-branch.ts";
import { stateContent } from "./publish.ts";
import { openPullRequest } from "./pull-request.ts";
import { type AttemptCount, RECORD_FILE } from "./record.ts";
import { pendingRuns, REQUEST_FILE, RESULT_FILE } from "./review-run.ts";
import { bindingReview, SETUP_PATH } from "./setup.ts";
import {
  type BindingView,
  firstUndone,
  HUMAN_STOP,
  type ItemView,
  locate,
  PHASE_STOP,
  type Position,
  QUESTION_STOP,
  questionResume,
  STATIONS,
  type Station,
  type StationName,
  type Where,
} from "./stations.ts";
import {
  attemptStep,
  commitItem,
  type ItemSession,
  keepItemRecord,
  openItem,
  pushItem,
  type StepContext,
  type StepIo,
  type StepOutcome,
  sameItem,
} from "./step.ts";
import {
  artifactFor,
  STEPS,
  type StepDefinition,
  stepDefinition,
} from "./steps.ts";
import {
  ActionError,
  type StopCause,
  stopRun,
  TOKEN_EXIT,
  tellPerson,
} from "./stop.ts";
import { takeItem } from "./take.ts";
import {
  type EventContent,
  type ItemComment,
  isListed,
} from "./tracker/contract.ts";

/**
 * An action of winch without a model (`take`, `pull-request`): it changes the session's record
 * and commits and pushes what it makes with `commitItem` and `pushItem`. It ends the run itself
 * only when it has said why: `stopped` when it told a person on the item, `failed` when it said on
 * stderr why the run cannot go on and nothing about the item needs a person. An action that
 * throws is followed by the stop `action-failed`, whose "How to resume" an `ActionError` gives.
 */
export type StationAction = (
  session: ItemSession,
  io: StepIo,
) => Promise<undefined | "stopped" | "failed">;

/**
 * The take (#38). It runs on a session that has not entered the item branch, so everything that
 * goes wrong in it is said on stderr and ends the run (`failed`), as an error while the run
 * opens the item does: a stop would commit on a branch the take had not made.
 */
const take: StationAction = async (session, io) => {
  try {
    return (await takeItem(session, io, PREFIX)) === "stopped"
      ? "stopped"
      : undefined;
  } catch (error) {
    io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
    return "failed";
  }
};

/** The actions this winch has, by name; each later item that builds one adds it here. */
export const ACTIONS: Readonly<Record<string, StationAction>> = {
  take,
  "pull-request": openPullRequest,
};

export interface RunContext extends StepContext {
  /** The actions that can run, by name; defaults to `ACTIONS`. */
  actions?: Readonly<Record<string, StationAction>>;
  /** The pause between two reads of a lagging pull request head, in milliseconds; defaults to a timer. */
  pause?: (ms: number) => Promise<void>;
}

/** What the command line gives a run besides the item. */
export interface RunOptions {
  /**
   * The identifier of a comment on the item's pull request with `/winch fix` (#69): the run
   * takes its order, or refuses it in one comment and starts nothing.
   */
  fixComment?: string;
  /**
   * The station the run ends before (#76): when the walk places the run there, it starts
   * nothing and ends with `UNTIL_EXIT`, so that another job takes the station from the branch.
   */
  until?: StationName;
  /**
   * `--wait-checks` (#176): when only the required checks keep the merge and one is not finished,
   * the run writes nothing and ends with `CHECKS_EXIT`.
   */
  waitChecks?: boolean;
}

const PREFIX = "winch run";

/** The exit code of a run that ended before the station `--until` names. */
export const UNTIL_EXIT = 4;

/**
 * The exit code of a run that waits for the verdict of the committed `review.md` to be published
 * again, on a head a stop's commit moved (#76); every other wait exits 0.
 */
export const PUBLISH_EXIT = 5;

/** The exit code of a run with `--wait-checks` whose merge waits for required checks (#176). */
export const CHECKS_EXIT = 6;

/** `winch run <item-ref>`. Returns the exit code. */
export async function runItem(
  ref: string,
  io: StepIo,
  context: RunContext,
  options: RunOptions = {},
): Promise<number> {
  let token: TokenWatch;
  try {
    token = new TokenWatch(
      context.env,
      context.now ?? (() => new Date()),
      context.fetch,
    );
  } catch (error) {
    io.stderr(
      `${PREFIX}: item ${ref} is not run: ${(error as Error).message}\n`,
    );
    return 1;
  }
  if (token.past) {
    io.stderr(
      `${PREFIX}: item ${ref} is not run: the GitHub token in ${TOKEN_NAMES} ended at ${token.end?.toISOString()}, as ${TOKEN_END_VARIABLE} says; start the run with a new token and its end\n`,
    );
    return 1;
  }
  let item: ItemSession | null = null as ItemSession | null;
  const code = await runStations(
    ref,
    io,
    { ...context, fetch: token.fetch },
    token,
    (session) => {
      item = session;
    },
    options,
  );
  if (item !== null) {
    const { repoDir, loaded, env, itemDir } = item;
    const at = {
      repoDir,
      item: item.item.ref,
      setup: loaded.setup,
      place: placeFromEnv(env),
      env,
    };
    await writeJobSummary(at, itemDir, io.stderr, PREFIX);
  }
  return code;
}

async function runStations(
  ref: string,
  io: StepIo,
  context: RunContext,
  token: TokenWatch,
  entered: (session: ItemSession) => void,
  options: RunOptions,
): Promise<number> {
  const steps = context.steps ?? STEPS;
  const actions = context.actions ?? ACTIONS;
  /** The stations this run finished, for the stop's comment. */
  const done: string[] = [];
  /** The station the run finished last; finding the run there again is a fault. */
  let finished: string | null = null;
  /** The item as this run opened it last, and the station it was at. */
  let last: ItemSession | null = null;
  let reached: Position | null = null;
  /** What git or GitHub said when the item could not be opened with a token that is gone. */
  let unopened: string | null = null;
  /** Whether the item could not be opened because it is done: its pull request is merged. */
  let mergedAlready = false;
  /** Whether a binding verdict may stand on the head that this turn has not read yet. */
  let unread = true;
  /** The item opened again, or null with the reason on stderr. */
  const open = async (): Promise<ItemSession | null> => {
    const known = last?.entered === true ? last : null;
    try {
      // With the token gone, neither the tracker nor, where git uses it too, origin answers.
      last =
        known !== null && token.gone
          ? sameItem(known, io)
          : await openItem(ref, context, io, PREFIX);
      return last;
    } catch (error) {
      // openItem() refuses a closed item in these words; the pull request says why it is closed.
      // Only when the run starts: one closed in the middle of it has work of this run left over,
      // which is no "done".
      const closed = /^item .+ is closed$/.test((error as Error).message);
      const merged =
        last === null && closed ? await mergedBefore(ref, context) : null;
      if (merged !== null) {
        io.stdout(`Run: item ${ref} is done: ${merged}\n`);
        mergedAlready = true;
        return null;
      }
      io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
      if (known === null || !token.gone) return null;
      unopened = (error as Error).message;
    }
    try {
      last = sameItem(known, io);
      return last;
    } catch (error) {
      io.stderr(
        `${PREFIX}: ${tokenEnded(token)}, and the item could not be read in this clone: ${(error as Error).message}\n`,
      );
      return null;
    }
  };
  /**
   * Whether a binding verdict may stand on the head: it is not read yet, or it is the request for
   * changes that the fix, next, answers. The verdict counts only for that commit, so one more
   * commit of winch would lose it, and the next run would wait for a verdict nobody publishes.
   */
  const judged = (session: ItemSession, next: string): boolean =>
    bindingPlace(session) &&
    session.record.pullRequest !== null &&
    (unread || next === "fix");
  /** The stop for the token, or only its words on stderr where the head has to stay. */
  const endForToken = async (
    session: ItemSession,
    cause: StopCause,
  ): Promise<number> => {
    if (!judged(session, cause.step)) {
      return stopRun(session, cause, done, io);
    }
    io.stderr(
      `${PREFIX}: item ${ref} is left as it is at ${cause.step}, without a commit, because a binding verdict may stand on the head of its pull request: ${cause.what}\n${cause.resume}\n`,
    );
    return cause.code ?? 1;
  };
  /**
   * The stop for a token that is gone; `failed` is what that made fail, as git or GitHub said it,
   * and `repair` what a person does about it besides the token.
   */
  const tokenStop = async (
    session: ItemSession | null,
    failed: string | null = null,
    repair: string | null = null,
  ): Promise<number> => {
    const now = session ?? (await open());
    if (now === null) return 1;
    const cause = tokenCause(
      nextStation(now, steps, reached),
      tokenEnded(token),
      failed ?? unopened,
      done,
      repair,
    );
    return endForToken(now, cause);
  };
  for (let turn = 0; ; turn += 1) {
    const session = await open();
    if (session === null) return mergedAlready ? 0 : 1;
    if (session.entered) entered(session);
    if (turn === 0) {
      const unbounded = unboundedLoop(session.loaded.setup.limits);
      if (unbounded !== null) {
        io.stderr(
          `${PREFIX}: item ${ref} is not run: ${SETUP_PATH} on the default branch sets no ${unbounded}, and without it a loop of the run has no end; set it there\n`,
        );
        return 1;
      }
      if (
        session.record.stopped !== null &&
        session.record.stopped.reason !== TOKEN_STOP &&
        session.record.attempts.length > 0
      ) {
        // A person's start after any stop but the token's begins the counts again.
        const counts = session.record.attempts;
        session.record.attempts = [];
        try {
          keepItemRecord(session, io, PREFIX);
        } catch (error) {
          session.record.attempts = counts;
          io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
          return 1;
        }
      }
      if (options.fixComment !== undefined) {
        let taken: number | null;
        try {
          taken = await takeFixOrder(session, steps, options.fixComment, io);
        } catch (error) {
          if (token.gone && session.entered) {
            return tokenStop(session, (error as Error).message);
          }
          io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
          return 1;
        }
        if (taken !== null) return taken;
      }
    }
    // A finished phase with a condition a person checks stops the run, decided from the record
    // (#162): a failed read, commit or push after the phase cannot skip it.
    const due = session.record.phases.find(
      (entry) => entry.humanCheck === "due",
    );
    if (due !== undefined && session.entered) {
      const human = humanConditionsOf(session, steps, due.phase);
      due.humanCheck = "asked";
      if (human.length > 0) {
        const finishedAt: Position = {
          station: "phase",
          phase: due.phase,
          round: null,
          opens: null,
          back: null,
        };
        return stopRun(
          session,
          humanStop(session, finishedAt, human),
          done,
          io,
        );
      }
    }
    unread = true;
    const commentLost = turn === 0 && (await catchUpState(session, io));
    if (token.gone && session.entered) return tokenStop(session);
    // A committed question takes its answers before the walk, which then goes on from them.
    let untaken: string[];
    try {
      keepAnswers(session, io);
      keepOrders(session, io);
      untaken = await takeAnswers(session, steps, io);
    } catch (error) {
      if (token.gone && session.entered) {
        return tokenStop(session, (error as Error).message);
      }
      io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
      return 1;
    }
    let binding: BindingView | { merged: string } | null;
    try {
      binding = await bindingView(session, context.pause ?? sleep);
    } catch (error) {
      const detail = `the run of item ${ref} cannot read the binding verdict from its pull request: ${(error as Error).message}`;
      if (token.gone) return tokenStop(session, detail);
      io.stderr(`${PREFIX}: ${detail}\n`);
      return 1;
    }
    if (binding !== null && "merged" in binding) {
      io.stdout(`Run: item ${ref} is done: ${binding.merged}\n`);
      return 0;
    }
    unread = false;
    const view = viewOf(session, steps, binding);
    let where: Where;
    try {
      where = locate(view);
    } catch (error) {
      io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
      return 1;
    }
    if ("end" in where) {
      return endApproved(
        session,
        where.end,
        binding !== null,
        io,
        options.waitChecks === true,
      );
    }
    if ("wait" in where) {
      let code = 0;
      if (where.unpublished === true && binding !== null) {
        try {
          if (await publishedBefore(session, binding)) code = PUBLISH_EXIT;
        } catch (error) {
          const detail = `the run of item ${ref} cannot read the binding verdict from its pull request: ${(error as Error).message}`;
          // Whether exit 5 is owed is unknown: the item is left as it is, as when the head's verdict cannot be read.
          unread = true;
          if (token.gone) return tokenStop(session, detail);
          io.stderr(`${PREFIX}: ${detail}\n`);
          return 1;
        }
      }
      // The request for changes is published again on the tip, and the fix is next: a `keep`
      // (#163) taken only there would move the tip once more, and the workflow publishes the
      // same review.md again only once.
      if (
        code === PUBLISH_EXIT &&
        binding?.judged?.verdict === "request-changes" &&
        changedDescription(session) !== null
      ) {
        try {
          if (!(await descriptionKept(session))) await takeKeep(session, io);
        } catch (error) {
          if (token.gone) return tokenStop(session, (error as Error).message);
          io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
          return 1;
        }
      }
      // Runs the review asked for are waited for whatever the head is, and `winch hand-back` goes
      // on from them by itself: only the wait for the head itself needs a person (#199).
      const runsPending =
        pendingRuns(
          view.committed(REQUEST_FILE),
          view.committed(RESULT_FILE),
          session.record.rounds.codeReview.length,
        ) !== null;
      if (binding !== null && binding.head !== binding.tip && !runsPending) {
        await tellPerson(
          session.tracker,
          ref,
          headDiffersEvent(session, binding),
          io,
          PREFIX,
        );
      }
      io.stdout(`Run: item ${ref} waits: ${where.wait}\n`);
      return code;
    }
    if ("fail" in where) {
      io.stderr(
        `${PREFIX}: the run of item ${ref} cannot go on: ${where.fail}\n`,
      );
      return 1;
    }
    if ("stop" in where) {
      const { kind, reason, step, round, why, resume, open } = where.stop;
      return stopRun(
        session,
        {
          kind,
          reason,
          step,
          round,
          what: why,
          resume,
          ...(open === undefined ? {} : { open }),
          ...(reason === QUESTION_STOP ? { takesAnswer: { untaken } } : {}),
        },
        done,
        io,
      );
    }
    const at = where.at;
    // Before the new state comment and anything else of the station: a run that ends here
    // commits nothing for it, as one that waits, and the next start goes on from the branch.
    if (at.station === options.until) {
      io.stdout(
        `Run: item ${ref} ends before ${label(at)}, as --until ${options.until} asks\n`,
      );
      return UNTIL_EXIT;
    }
    reached = at;
    // Only here: a run that is done or waits commits nothing, so it could not keep the identifier.
    if (commentLost && !judged(session, at.station)) {
      await newStateComment(session, io);
    }
    if (token.gone && session.entered) return tokenStop(session);
    const station = STATIONS[at.station];
    if (label(at) === finished) {
      io.stderr(
        `${PREFIX}: ${label(at)} of item ${ref} completed, but what it committed does not make it done, so the run would do it again; the step's artifact does not say what the run reads from it\n`,
      );
      return 1;
    }
    const missing = missingStation(station, steps, actions);
    if (missing !== null) {
      io.stderr(
        `${PREFIX}: the run of item ${ref} reached ${label(at)}, and ${missing}\n`,
      );
      return 1;
    }
    // A description that changed after the take (#163): the requirements the station would be
    // held to are no longer the item's. The take itself reads the description anew. Only here,
    // and in the wait for a request for changes to be published again (above), is a `keep`
    // taken: a run that ends, waits otherwise or stops for something else commits none.
    if (session.entered && at.station !== "take") {
      const change = changedDescription(session);
      if (change !== null) {
        let keep: "kept" | Awaited<ReturnType<typeof takeKeep>>;
        try {
          keep = (await descriptionKept(session))
            ? "kept"
            : await takeKeep(session, io);
        } catch (error) {
          if (token.gone) return tokenStop(session, (error as Error).message);
          io.stderr(`${PREFIX}: ${(error as Error).message}\n`);
          return 1;
        }
        // The commit moved the head, so the next turn reads the verdict for it anew.
        if (keep === "taken") continue;
        if (keep !== "kept") {
          return stopRun(
            session,
            {
              kind: "question",
              reason: DESCRIPTION_STOP,
              step: at.station,
              round: at.round,
              what: `the description of item ${ref} changed after the take.\nAdded lines: ${quoted(change.added)}\nRemoved lines: ${quoted(change.removed)}`,
              resume:
                "Put the description back as it was taken, or open a new item for the new text; or answer /winch answer keep to go on with the requirements as taken.",
              takesAnswer: { untaken: keep.untaken },
            },
            done,
            io,
          );
        }
      }
    }
    // The take comes first: before it the item has no branch that could hold the stop.
    if (session.entered && token.short) {
      return endForToken(
        session,
        tokenCause(
          at,
          `the GitHub token in ${TOKEN_NAMES} is running out: it ends at ${token.end?.toISOString()}, as ${TOKEN_END_VARIABLE} says, and winch starts a station only with ${STATION_MINUTES} minutes left`,
          null,
          done,
        ),
      );
    }
    // Going on past a stop: the commit of the step or action that completes carries `stopped`
    // cleared, and the signal goes after it, so neither goes before the run went on.
    const wentOn = () => clearNeedsHuman(session, io);
    io.stdout(`Run: ${label(at)} for item ${ref}\n`);

    if ("action" in station.runs) {
      const action = actions[station.runs.action] as StationAction;
      // The action commits the record it is handed; one that throws is followed by the stop,
      // which commits `stopped` again.
      session.record.stopped = null;
      try {
        const ended = await action(session, io);
        if (ended !== undefined) return 1;
      } catch (error) {
        if (token.gone) {
          return tokenStop(
            session,
            `winch's ${at.station} failed: ${(error as Error).message}`,
            error instanceof ActionError ? error.resume : null,
          );
        }
        return stopRun(
          session,
          {
            kind: "run-stopped",
            reason: "action-failed",
            step: at.station,
            round: null,
            what: `winch's ${at.station} failed: ${(error as Error).message}`,
            resume:
              error instanceof ActionError
                ? error.resume
                : `Repair what failed; the next run does ${at.station} again.`,
          },
          done,
          io,
        );
      }
      await wentOn();
      done.push(label(at));
      finished = label(at);
      continue;
    }

    const stepName = station.runs.step;
    // A fix of a round a person ordered gets the order and the newer comments (#69).
    let order: OrderInputs | null;
    try {
      order = stepName === "fix" ? await orderInputs(session, at.round) : null;
    } catch (error) {
      const detail = `${label(at)} was not started: ${(error as Error).message}`;
      if (token.gone) return tokenStop(session, detail);
      io.stderr(`${PREFIX}: ${detail}\n`);
      return 1;
    }
    const outcome = await attemptStep(stepName, ref, io, context, {
      ...(order === null
        ? {}
        : { named: order.named, handed: () => order.files }),
      ...(at.phase === null ? {} : { phase: at.phase }),
      ...(at.round === null ? {} : { round: at.round }),
      ...(at.opens === null ? {} : { opens: at.opens }),
      ...(at.back === null ? {} : { backFrom: at.back }),
      clearStop: true,
      ...(token.end === null ? {} : { tokenShort: () => token.reserved }),
    });
    // No attempt started, and winch step said why; inside a run that is a failure, never usage.
    if (outcome.kind === "error") {
      return token.gone
        ? tokenStop(null, `${label(at)} was not started: ${outcome.detail}`)
        : 1;
    }
    if (outcome.kind === "interrupted") return outcome.code;
    if (outcome.kind === "token-end") {
      return endForToken(
        session,
        tokenCause(
          at,
          `the GitHub token in ${TOKEN_NAMES} is running out: it ends at ${token.end?.toISOString()}, as ${TOKEN_END_VARIABLE} says, and less than ${TOKEN_RESERVE_MINUTES} minutes were left while ${label(at)} was running`,
          `${label(at)} was stopped, and its unfinished change was not kept.`,
          done,
        ),
      );
    }
    if (outcome.kind === "completed") {
      await wentOn();
      const end =
        outcome.facts === null
          ? null
          : (station.ends?.(outcome.facts, at) ?? null);
      // With a binding review the verdict counts only once it is on the pull request (#67): the
      // attempt ends this run, and a later run reads the verdict from the host.
      const waits =
        bindingPlace(session) && outcome.facts !== null
          ? (station.waits?.(outcome.facts, at) ?? null)
          : null;
      if (waits !== null) {
        io.stdout(`Run: item ${ref} waits: ${waits}\n`);
        return 0;
      }
      if (end !== null) {
        return session.loaded.setup.merge === "auto"
          ? endAdvisory(session, end, io)
          : endApproved(session, end, false, io);
      }
      if (at.station === "phase") {
        const phased = await open();
        if (phased === null) return 1;
        const unrecorded = phaseDone(
          phased,
          at,
          outcome,
          io,
          humanConditionsOf(phased, steps, at.phase as number).length > 0,
        );
        if (unrecorded !== null) {
          if (token.gone) return tokenStop(null, unrecorded);
          io.stderr(`${PREFIX}: ${unrecorded}\n`);
          return 1;
        }
        done.push(label(at));
        // A condition a person checks: the record says `due`, and the top of the next turn stops
        // the run for that person.
        finished = label(at);
        continue;
      }
      done.push(label(at));
      finished = label(at);
      continue;
    }
    if (
      outcome.kind === "failed" &&
      outcome.cause === "publish-failed" &&
      token.gone
    ) {
      return tokenStop(null, `${label(at)} failed: ${outcome.detail}`);
    }
    const definition = stepDefinition(stepName, steps) as StepDefinition;
    const limit = view.limits.fixAttempts;
    const repairable =
      outcome.kind === "failed" &&
      (definition.retry ?? []).includes(outcome.cause);
    const fixRound = stepName === "fix" ? at.round : null;
    if (repairable && (at.phase !== null || fixRound !== null)) {
      // The count of a phase, and of the fix of a code review round, is the record's: written
      // into the working tree before the next attempt, which goes on from it, and committed by
      // the stop.
      const after = await open();
      if (after === null) return 1;
      const limits = after.loaded.setup.limits;
      const entry =
        at.phase !== null
          ? after.record.phases.find((e) => e.phase === at.phase)
          : after.record.rounds.codeReview.find((e) => e.round === fixRound);
      const used = entry?.fixAttempts ?? 0;
      const refusal =
        at.phase !== null
          ? fixAttemptRefusal(after.record, limits, at.phase)
          : fixRoundRefusal(after.record, limits, fixRound as number);
      if (refusal === null && entry !== undefined) {
        entry.fixAttempts = used + 1;
        try {
          keepItemRecord(after, io, PREFIX);
        } catch (error) {
          entry.fixAttempts = used;
          return stopRun(
            after,
            failureStop(
              outcome,
              at,
              used,
              `; the count of its fix attempts could not be written into the record: ${(error as Error).message}`,
            ),
            done,
            io,
          );
        }
        finished = null;
        io.stderr(
          `${PREFIX}: ${outcome.kind === "failed" ? outcome.cause : ""} is the agent's to repair: ${label(at)} is attempted again (${used + 1} of ${after.loaded.setup.limits.fixAttempts})\n`,
        );
        continue;
      }
      return stopRun(
        after,
        failureStop(outcome, at, used, "", refusal),
        done,
        io,
      );
    }
    // A plan written again after a phase sent the run back is another plan than the first.
    const after = await open();
    if (after === null) return 1;
    const counted = after.record.attempts.find(
      (e) =>
        e.station === at.station &&
        e.phase === at.phase &&
        e.round === at.round &&
        e.back === at.back,
    );
    const again = counted?.again ?? 0;
    if (repairable && again < (limit ?? 0)) {
      // The count is the record's, written into the working tree before the next attempt, so a
      // resume in another clone goes on with it; the stop commits it.
      const entry: AttemptCount = counted ?? {
        station: at.station as AttemptCount["station"],
        phase: at.phase,
        round: at.round,
        back: at.back,
        again: 0,
      };
      if (counted === undefined) after.record.attempts.push(entry);
      entry.again = again + 1;
      try {
        keepItemRecord(after, io, PREFIX);
      } catch (error) {
        if (counted === undefined) after.record.attempts.pop();
        else entry.again = again;
        return stopRun(
          after,
          failureStop(
            outcome,
            at,
            again,
            `; the count of its attempts could not be written into the record: ${(error as Error).message}`,
          ),
          done,
          io,
        );
      }
      finished = null;
      io.stderr(
        `${PREFIX}: ${outcome.kind === "failed" ? outcome.cause : ""} is the agent's to repair: ${label(at)} is attempted again (${again + 1} of ${limit})\n`,
      );
      continue;
    }
    if (outcome.kind === "phase-stop") {
      const path = `${after.itemDir}/${artifactFor(definition, at.phase ?? undefined).artifact}`;
      const file = { path, content: outcome.artifact };
      if (outcome.back) {
        // The plan's row reads the committed file and sends the run back to plan.
        try {
          commitItem(
            after,
            [file],
            `Send item ${ref} back to plan from ${label(at)}`,
            io,
            PREFIX,
          );
        } catch (error) {
          io.stderr(
            `${PREFIX}: ${label(at)} sends the run back to plan, and ${path} could not be committed: ${(error as Error).message}; nothing of it is on the item branch, so the next run attempts ${label(at)} again\n`,
          );
          return 1;
        }
        try {
          pushItem(after);
        } catch (error) {
          if (token.gone) {
            return tokenStop(
              after,
              `${label(at)} sends the run back to plan, and the commit of ${path} could not be pushed: ${(error as Error).message}`,
            );
          }
          io.stderr(
            `${PREFIX}: ${label(at)} sends the run back to plan, and the commit of ${path} could not be pushed: ${(error as Error).message}; the next run in this clone goes on from that commit and writes the plan again, and pushes it with the plan; a run in another clone attempts ${label(at)} again\n`,
          );
          return 1;
        }
        io.stdout(`Run: ${label(at)} sends item ${ref} back to plan\n`);
        finished = null;
        continue;
      }
      return stopRun(
        after,
        {
          kind: "question",
          reason: PHASE_STOP,
          step: stepName,
          round: null,
          what: [
            outcome.malformed
              ? `${label(at)} does not count as done: ${path} holds no result winch can count:`
              : `${label(at)} stopped: ${path} says under "## Stop":`,
            ...outcome.detail.split("\n"),
          ].join("\n"),
          resume: outcome.malformed
            ? `Read ${path} on the item branch. The file itself needs no repair: the next winch run attempts ${label(at)} again from the start. If the file tells of something that has to change first, change it before that run: the plan (commit plan.md on the item branch; it is reviewed again before any phase goes on), the requirements, or the repository.`
            : `Read ${path} on the item branch, and change what its stop is about: the plan (commit plan.md on the item branch; it is reviewed again before any phase goes on), the requirements, or the repository. The next winch run attempts ${label(at)} again from the start.`,
          files: [file],
          // `untaken` is of this phase's stop before: the attempt ran because nothing answered it.
          ...(outcome.malformed ? {} : { takesAnswer: { untaken } }),
        },
        done,
        io,
      );
    }
    if (outcome.kind === "question") {
      return stopRun(
        after,
        {
          kind: "question",
          reason: QUESTION_STOP,
          step: stepName,
          round: at.round,
          what: outcome.detail.trimEnd(),
          resume: questionResume(definition.artifact),
          files: [
            {
              path: `${after.itemDir}/${definition.artifact}`,
              content: outcome.artifact,
            },
          ],
          // What was not taken was written for the question before this one.
          takesAnswer: { untaken: [] },
        },
        done,
        io,
      );
    }
    // A phase's attempts made again, and a fix's, are the record's count; any other station's,
    // this run's.
    const tries =
      at.phase !== null
        ? (after.record.phases.find((e) => e.phase === at.phase)?.fixAttempts ??
          0)
        : fixRound !== null
          ? (after.record.rounds.codeReview.find((e) => e.round === fixRound)
              ?.fixAttempts ?? 0)
          : again;
    return stopRun(after, failureStop(outcome, at, tries), done, io);
  }
}

/**
 * The end of a run whose review approved: who merges the pull request is settled first
 * (`settleMerge()`), because an approve whose head moved is no end. Returns the exit code.
 */
async function endApproved(
  session: ItemSession,
  end: string,
  binding: boolean,
  io: StepIo,
  waitChecks = false,
): Promise<number> {
  const merge = await settleMerge(session, binding, io, waitChecks);
  const run = `Run: item ${session.item.ref}`;
  if (merge !== null && "unfinished" in merge) {
    io.stdout(`${run} waits: ${merge.unfinished}\n`);
    return CHECKS_EXIT;
  }
  if (merge !== null && "moved" in merge) {
    io.stdout(`${run} waits: ${merge.moved}\n`);
    return 0;
  }
  if (merge !== null && merge.code !== 0) return merge.code;
  io.stdout(`${run} is done: ${end}\n`);
  if (merge !== null) io.stdout(`Merge: ${merge.line}\n`);
  return 0;
}

/**
 * The same after an advisory approve with `merge: auto`. The attempt changed the item's signals,
 * so those are read again; the head stays the commit this clone is at, which the review judged,
 * whatever was pushed or closed meanwhile.
 */
async function endAdvisory(
  session: ItemSession,
  end: string,
  io: StepIo,
): Promise<number> {
  let approved: ItemSession;
  try {
    const item = await session.tracker.read(session.item.ref);
    approved = { ...sameItem(session, io), item };
  } catch (error) {
    io.stderr(
      `${PREFIX}: who merges item ${session.item.ref} is not settled: ${(error as Error).message}\n`,
    );
    return 1;
  }
  return endApproved(approved, end, false, io);
}

/** The conditions of the committed plan's phase that a person checks. */
function humanConditionsOf(
  session: ItemSession,
  steps: Readonly<Record<string, StepDefinition>>,
  phase: number,
): string[] {
  const plan = viewOf(session, steps).committed("plan.md");
  return plan === null ? [] : humanConditions(plan.toString("utf8"), phase);
}

/**
 * The stop after a committed phase with conditions a person checks. winch does not record that a
 * person checked: the phase is done, so the next run goes on with the phase after it.
 */
function humanStop(
  session: ItemSession,
  at: Position,
  human: readonly string[],
): StopCause {
  const commit =
    session.record.phases.find((entry) => entry.phase === at.phase)?.commit ??
    session.tip;
  const these = human.length === 1 ? "this condition" : "these conditions";
  return {
    kind: "question",
    reason: HUMAN_STOP,
    step: "phase",
    round: null,
    what: [
      `${label(at)} is committed at ${commit}, and the plan says a person checks ${these} of it:`,
      ...human,
    ].join("\n"),
    resume: `Check ${these} on ${session.branch.branch} at ${commit}. No answer is taken from a comment here: starting the run again is what says that ${human.length === 1 ? "it holds" : "they hold"}. winch does not record that a person checked a condition: the next winch run goes on after ${label(at)}. To have the phase done again, commit on the item branch a plan.md that names it under "## Phases to do again"; it is reviewed before any further phase.`,
  };
}

/** The loop limit the setup leaves out, by its key, or null when it sets both. */
function unboundedLoop(limits: Limits): string | null {
  if (limits.rounds === null) return "limits.rounds";
  if (limits.fixAttempts === null) return "limits.fix-attempts";
  return null;
}

/** Clears `needs-human` when the item carries it; a failure is said and changes nothing else. */
async function clearNeedsHuman(
  session: ItemSession,
  io: StepIo,
): Promise<void> {
  if (!session.item.signals.includes("needs-human")) return;
  try {
    await session.tracker.clearSignal(session.item.ref, "needs-human");
  } catch (error) {
    io.stderr(
      `${PREFIX}: needs-human was not cleared on item ${session.item.ref}: ${(error as Error).message}\n`,
    );
  }
}

/** Why the token is of no use any more. A 401 does not tell an expired token from a revoked one. */
function tokenEnded(token: TokenWatch): string {
  return token.refusal === null
    ? `the GitHub token in ${TOKEN_NAMES} ended at ${token.end?.toISOString()}, as ${TOKEN_END_VARIABLE} says`
    : `the GitHub token in ${TOKEN_NAMES} expired or was revoked while the run went on: ${token.refusal}`;
}

/**
 * The station a run that stops for its token would have done next. The binding verdict cannot be
 * read then, so where the walk names no station the stop names the one the run was at.
 */
function nextStation(
  session: ItemSession,
  steps: Readonly<Record<string, StepDefinition>>,
  at: Position | null,
): Pick<Position, "station" | "round"> {
  try {
    const where = locate(viewOf(session, steps));
    if ("at" in where) return where.at;
  } catch {
    // What the walk cannot read, the next run says.
  }
  return at ?? { station: "take", round: null };
}

/** The one stop for the token, before a station (`failed` null) or in the middle of one. */
function tokenCause(
  at: Pick<Position, "station" | "round">,
  why: string,
  failed: string | null,
  done: readonly string[],
  repair: string | null = null,
): StopCause {
  return {
    kind: "run-stopped",
    reason: TOKEN_STOP,
    step: at.station,
    round: at.round,
    what: [
      why,
      ...(failed === null ? [] : [failed]),
      ...(done.length > 0
        ? []
        : [
            "This start finished no station. When that repeats with a fresh token, the station does not fit into the token's life: make it smaller, for a phase in plan.md.",
          ]),
    ].join("\n"),
    resume: `${repair === null ? "" : `${repair} `}Give the run a new token in ${TOKEN_NAMES}, with its end in ${TOKEN_END_VARIABLE} when it has one.`,
    // Every station in the list is on origin: one whose push failed did not complete.
    code: done.length > 0 ? TOKEN_EXIT : 1,
  };
}

/**
 * Whether the item's state comment may be behind its record: the publishing of the last step did
 * not end, or the run stopped right after a step whose comment a refused token kept from being
 * written. The record says so alone; the comment is not read.
 */
function stateOwed(record: ItemSession["record"]): boolean {
  return (
    record.counters.attempts > 0 &&
    (record.publishing !== null ||
      record.stopped?.reason === TOKEN_STOP ||
      record.stopped?.reason === HUMAN_STOP)
  );
}

/**
 * Writes the state comment an earlier start could not, through its stored identifier, before any
 * station. Returns whether a new comment is needed instead: none was written yet, or the stored
 * one is gone. Any other failure is said on stderr and the run goes on: the next step writes it.
 */
async function catchUpState(
  session: ItemSession,
  io: StepIo,
): Promise<boolean> {
  const { item, record, tracker } = session;
  if (!session.entered || !stateOwed(record)) return false;
  const stored = record.stateComment;
  if (stored === null) return true;
  try {
    await tracker.writeStateComment(item.ref, startedAgain(session), stored);
  } catch (error) {
    const what = `the state comment on item ${item.ref}`;
    if ((error as { kind?: unknown }).kind === "not-found") {
      io.stderr(
        `${PREFIX}: ${what} (${stored}) cannot be found; winch writes a new one when the run goes on\n`,
      );
      return true;
    }
    io.stderr(
      `${PREFIX}: ${what} was not written: ${(error as Error).message}; the next step writes it\n`,
    );
  }
  return false;
}

/** Writes the state comment anew, and commits and pushes its identifier at once. */
async function newStateComment(
  session: ItemSession,
  io: StepIo,
): Promise<void> {
  const { item, record, tracker } = session;
  const what = `the state comment on item ${item.ref}`;
  try {
    record.stateComment = await tracker.writeStateComment(
      item.ref,
      startedAgain(session),
      null,
    );
  } catch (error) {
    io.stderr(
      `${PREFIX}: ${what} was not written: ${(error as Error).message}; the next step writes it\n`,
    );
    return;
  }
  try {
    commitItem(
      session,
      [],
      `Record the state comment of item ${item.ref}`,
      io,
      PREFIX,
    );
    pushItem(session);
  } catch (error) {
    io.stderr(
      `${PREFIX}: the identifier of ${what} did not reach origin: ${(error as Error).message}; a run in another clone would write a second one\n`,
    );
  }
}

/** The state comment of a start, as the record tells the item's state. */
function startedAgain(session: ItemSession) {
  const { item, record } = session;
  return stateContent({
    item,
    step: PREFIX,
    attemptId: "none: written at the start of a run",
    outcome:
      record.stopped === null
        ? "started again; the publishing of the last step had not ended"
        : `started again after the stop ${record.stopped.reason}`,
    branch: session.branch.branch,
    record,
    at: session.now().toISOString(),
  });
}

/** What a person repairs after the attempts of a failure the step repairs are used up. */
function repairWhat(cause: string, step: string): string {
  if (cause === "checks-failed") return "Repair what keeps the checks red";
  if (cause === "invalid-review" || cause === "stale-artifact") {
    return `Repair what keeps ${step} from answering every critical finding of review.md that is open or upheld (what winch refused in the last attempt is above)`;
  }
  return `Repair what made it fail (${cause})`;
}

/** The failure a run stops at again, said as a person reads it. */
function failedHow(cause: string): string {
  if (cause === "checks-failed") return "red checks";
  if (cause === "invalid-review") return "refused answer";
  if (cause === "stale-artifact") return "review.md left as it was";
  return `failure (${cause})`;
}

/**
 * The stop after an attempt that was refused or failed with a cause no attempt repairs, or whose
 * attempts are used up (`refusal`, for a phase, says how).
 */
function failureStop(
  outcome: Extract<StepOutcome, { kind: "failed" | "refused" }>,
  at: Position,
  again: number,
  also = "",
  refusal: string | null = null,
): StopCause {
  const step = STATIONS[at.station].runs;
  const name = "step" in step ? step.step : at.station;
  if (outcome.kind === "refused") {
    return {
      kind: "run-stopped",
      reason: BUDGET_STOP,
      step: name,
      round: at.round,
      what: `${label(at)} was not started: ${outcome.detail}`,
      resume:
        "Raise limits.budget-usd in .winch/setup.yaml on the default branch, if the item may cost more.",
    };
  }
  const after =
    again === 0
      ? ""
      : ` after ${again} more ${again === 1 ? "attempt" : "attempts"}`;
  return {
    kind: "run-stopped",
    reason: outcome.cause,
    step: name,
    round: at.round,
    what: `${label(at)} failed${after} (${outcome.cause}): ${outcome.detail}${also}${refusal === null ? "" : `\n${refusal}`}`,
    resume:
      outcome.cause === "machine-path"
        ? `Nothing of the attempt was committed, and nothing in the item has to be repaired (the refused text is kept in the git directory of the clone that ran the step): winch should have replaced the path itself, so report it as a fault of winch; the next run attempts ${label(at)} again.`
        : outcome.cause === "checks-environment"
          ? `Make the checks runnable where winch runs them (the command, the tools it needs, the machine), or change checks in .winch/setup.yaml on the default branch; the next run attempts ${label(at)} again; the stopped attempt used no fix attempt.`
          : refusal !== null
            ? `${repairWhat(outcome.cause, name)}, or raise limits.fix-attempts in .winch/setup.yaml on the default branch: the record keeps the count, so the next run attempts ${label(at)} once and stops again at its first ${failedHow(outcome.cause)} while no fix attempt is left.`
            : `Repair what failed; the next run attempts ${label(at)} again.`,
  };
}

/**
 * Records the commit that finished the phase in the record's `phases` and pushes it, so that the
 * phase is done for every later run. Null, or why that failed: the next run does the phase again.
 */
function phaseDone(
  session: ItemSession,
  at: Position,
  outcome: Extract<StepOutcome, { kind: "completed" }>,
  io: StepIo,
  human: boolean,
): string | null {
  const phase = at.phase as number;
  const phases = session.record.phases.filter((entry) => entry.phase < phase);
  const under = session.record.phases.find((entry) => entry.phase === phase);
  phases.push({
    phase,
    commit: outcome.commit ?? session.tip,
    fixAttempts: under?.fixAttempts ?? 0,
    humanCheck: human ? "due" : null,
  });
  session.record.phases = phases;
  try {
    commitItem(
      session,
      [],
      `Record phase ${phase} of item ${session.item.ref} as done`,
      io,
      PREFIX,
    );
    pushItem(session);
    return null;
  } catch (error) {
    return `phase ${phase} is not recorded as done: ${(error as Error).message}`;
  }
}

/** Why the run cannot do what the station needs, or null when it can. */
function missingStation(
  station: Station,
  steps: Readonly<Record<string, StepDefinition>>,
  actions: Readonly<Record<string, StationAction>>,
): string | null {
  const runs = station.runs;
  if ("action" in runs) {
    return Object.hasOwn(actions, runs.action)
      ? null
      : `this winch does not have its action ${runs.action} yet`;
  }
  if (stepDefinition(runs.step, steps) === null) {
    return `this winch does not have the step ${runs.step} yet`;
  }
  return null;
}

function label(at: Position): string {
  if (at.phase !== null) return `${at.station} ${at.phase}`;
  return at.round === null ? at.station : `${at.station} (round ${at.round})`;
}

/**
 * The pauses before each further read of a pull request's head that is not the commit the run
 * goes on from (#199): GitHub can still show an earlier commit for a while after a push, and no
 * later event starts the run again, so the run asks again, 5 more times and 59 seconds in all,
 * before it ends with a wait and tells a person. The pause is not cut short: the run has no
 * signal to stop it.
 */
const HEAD_PAUSES_MS: readonly number[] = [2000, 4000, 8000, 15000, 30000];

/**
 * The event comment of a run that ends on a head that still lags (#199), built like the one of
 * `stopEvent()`. It names both commits and says only that they differ, not which is newer: a
 * person may have pushed. Nothing is committed for it: that would move the tip once more.
 */
function headDiffersEvent(
  session: ItemSession,
  binding: BindingView,
): EventContent {
  const { item, branch } = session;
  return {
    kind: "run-stopped",
    title: item.title,
    fields: [
      { name: "Stopped at", value: "review" },
      { name: "Reason", value: "head-differs" },
      { name: "Branch", value: branch.branch },
    ],
    sections: [
      {
        heading: "What failed",
        lines: [
          `The pull request's head is ${binding.head}, and the item branch ${branch.branch} is at ${binding.tip}. The two commits differ, and the pull request did not show the branch's commit after ${HEAD_PAUSES_MS.length} more reads.`,
          "The pull request shows no code review of the branch's tip.",
        ],
      },
      {
        heading: "How to resume",
        lines: [
          `Start the run again (docs/setup.md, "Starts"): it goes on from the last commit on ${branch.branch} once the pull request shows it.`,
        ],
      },
    ],
  };
}

/** The default pause: a timer. */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the code review of this session counts toward the merge: binding, on CI (#67). */
function bindingPlace(session: ItemSession): boolean {
  return bindingReview(session.loaded.setup, placeFromEnv(session.env));
}

/**
 * The pull request's head and the reviewer's verdict for it, for a binding review with a pull
 * request in the record; null otherwise. A pull request that is not open has no verdict to wait
 * for or go on from, and neither has one from a fork or into another branch than the default
 * one: the guard refuses those for good, so the run fails. `moved` asks the guard's own question
 * of the committed `review.md`, so the run reviews a head the guard refuses instead of waiting.
 * A pull request merged at the commit the run would go on from leaves nothing to do (#68).
 */
async function bindingView(
  session: ItemSession,
  pause: (ms: number) => Promise<void>,
): Promise<BindingView | { merged: string } | null> {
  const pullRequest = session.record.pullRequest;
  const identity = session.loaded.setup.reviewer.identity;
  if (!bindingPlace(session) || pullRequest === null || identity === null) {
    return null;
  }
  let state = await session.host.pullRequestState(pullRequest.id);
  for (let read = 0; ; read += 1) {
    if (
      mergedInto(state, defaultBranch(session.loaded)) &&
      state.head === session.tip
    ) {
      return { merged: mergedText(pullRequest.url, state.head) };
    }
    const refused = pullRequestRefusal(
      state,
      pullRequest.url,
      defaultBranch(session.loaded),
    );
    if (refused !== null) throw new Error(refused);
    const wait = HEAD_PAUSES_MS[read];
    if (state.head === session.tip || wait === undefined) break;
    await pause(wait);
    state = await session.host.pullRequestState(pullRequest.id);
  }
  const review = await session.host.verdictFor(
    pullRequest.id,
    state.head,
    identity,
  );
  const committed = fileAt(
    session.repoDir,
    session.tip,
    `${session.itemDir}/review.md`,
    session.env,
  );
  const judged = committed.kind === "file" ? judgedBy(committed.content) : null;
  const moved =
    judged === null || state.head !== session.tip
      ? null
      : codeMoved(
          session.repoDir,
          judged,
          session.tip,
          session.itemDir,
          session.env,
        );
  return {
    head: state.head,
    tip: session.tip,
    verdict: review?.verdict ?? null,
    moved,
    ...(judged === null
      ? {}
      : { judged: { verdict: judged.verdict, commit: judged.commit } }),
  };
}

/**
 * For the wait for publishing only: whether the reviewer's identity gave the verdict of the
 * committed `review.md` natively on a commit from the one it judged up to the tip, the tip left
 * out, since `bindingView()` read the tip's verdict and the wait means it is not that one (#76).
 * A tip whose history does not hold the judged commit has none. Throws, naming the commit, when
 * the host cannot say: a run that cannot tell must not end as if nothing were to publish.
 */
async function publishedBefore(
  session: ItemSession,
  binding: BindingView,
): Promise<boolean> {
  const pullRequestId = session.record.pullRequest?.id;
  const identity = session.loaded.setup.reviewer.identity;
  const judged = binding.judged;
  if (
    pullRequestId === undefined ||
    identity === null ||
    judged === undefined
  ) {
    return false;
  }
  const { repoDir, tip, env } = session;
  const ancestor = runGit(
    repoDir,
    ["merge-base", "--is-ancestor", judged.commit, tip],
    env,
  );
  if (!ancestor.ok) return false;
  const since = gitOrFail(
    repoDir,
    ["rev-list", "--ancestry-path", `${judged.commit}..${tip}`],
    `cannot list the commits from ${judged.commit} to ${tip}`,
    env,
  )
    .split("\n")
    .filter((commit) => commit !== "" && commit !== tip);
  for (const commit of [...since, judged.commit]) {
    let review: Awaited<ReturnType<typeof session.host.verdictFor>>;
    try {
      review = await session.host.verdictFor(pullRequestId, commit, identity);
    } catch (error) {
      throw new Error(
        `the native review of ${identity} on the earlier commit ${commit} could not be read, so winch cannot tell whether the verdict of review.md is to be published again: ${(error as Error).message}`,
      );
    }
    if (review?.verdict === judged.verdict) return true;
  }
  return false;
}

/**
 * Makes the working tree's `answers.md` the one the item branch holds, or none: the next agent
 * reads it as what a person decided, and an earlier agent may have written one.
 */
function keepAnswers(session: ItemSession, io: StepIo): void {
  if (!session.entered) return;
  const { repoDir } = session;
  const path = `${session.itemDir}/${ANSWERS_FILE}`;
  const answers = committedAnswers(session);
  if (answers.length > 0) {
    const text = answersText(answers);
    if (readOwnFile(repoDir, path)?.equals(Buffer.from(text))) return;
    writeOwnFile(repoDir, path, text, { repair: true });
    io.stderr(
      `${PREFIX}: ${path} in the working tree was not the one on ${session.branch.branch}, and is now\n`,
    );
    return;
  }
  const file = join(repoDir, path);
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return;
  rmSync(file, { recursive: true, force: true });
  io.stderr(
    `${PREFIX}: removed ${path} from the working tree: no commit of ${session.branch.branch} holds it, so it is no answer winch took\n`,
  );
}

/**
 * The question a committed file asks a person now, or null: the open questions of the plan, or
 * the well-formed `## Stop` of the first phase not done, made under the plan the branch holds. A
 * stop that goes back to `plan` by itself asks nobody, and a file without a result winch can
 * count asks nothing.
 */
function openQuestion(
  view: ItemView,
  steps: Readonly<Record<string, StepDefinition>>,
): Question | null {
  const plan = view.committed("plan.md");
  if (plan === null) return null;
  const questions = view.facts("plan")?.questions ?? [];
  if (questions.length > 0) {
    return {
      file: "plan.md",
      sha256: sha256Of(plan),
      asked: questions.map((question) => `- ${question}`).join("\n"),
    };
  }
  const phase = firstUndone(view.record);
  const file = `phases/${phase}.md`;
  const content = view.committed(file);
  if (
    content === null ||
    view.facts("phase", phase)?.planSha256 !== sha256Of(plan)
  ) {
    return null;
  }
  const stop = stepDefinition("phase", steps)?.stop?.(content.toString("utf8"));
  if (stop == null || stop.back || stop.malformed) return null;
  return { file, sha256: sha256Of(content), asked: stop.why };
}

/** The time of the last commit on the item branch that changed this file of the item folder. */
function committedAt(session: ItemSession, file: string): string {
  const path = `${session.itemDir}/${file}`;
  return gitOrFail(
    session.repoDir,
    ["log", "-1", "--format=%cI", session.tip, "--", `:(top,literal)${path}`],
    `cannot tell when ${path} was committed`,
    session.env,
  );
}

/** Every comment of the item, for an answer to `asked`. Throws when they cannot be read. */
async function commentsOf(
  session: ItemSession,
  asked: string,
): Promise<ItemComment[]> {
  const { item, tracker } = session;
  try {
    return await tracker.commentsSince(
      item.ref,
      ALL_COMMENTS,
      session.loaded.setup.tracker.allowed,
    );
  } catch (error) {
    throw new Error(
      `the comments of item ${item.ref} could not be read for an answer to ${asked}, so nothing was started: ${(error as Error).message}`,
    );
  }
}

/**
 * Takes the answers to the question a committed file asks: commits them in `answers.md` with the
 * record, pushes, and posts the event `answer`. Returns what it did not take, as lines for a
 * person. Throws when the comments cannot be read, or the commit or the push fails: the run ends
 * before a paid attempt that would not know the answer, or could not publish what it makes of it.
 *
 * An answer is new when it was written since the commit that asked and `answers.md` does not name
 * its comment. That time is the machine's and the comment's is the tracker's, so every comment is
 * read, and one that seems older is counted for the person instead of passed over.
 *
 * While the description is changed and not kept (#163), a `keep` written since its last edit is
 * never the file's answer, and no text is once the file's question is answered: those belong to
 * the description's question, which `takeKeep()` asks where the run would stop for it.
 */
async function takeAnswers(
  session: ItemSession,
  steps: Readonly<Record<string, StepDefinition>>,
  io: StepIo,
): Promise<string[]> {
  if (!session.entered) return [];
  const changed = changedDescription(session) !== null;
  const kept = changed && (await descriptionKept(session));
  if (kept) pushKept(session);
  const view = viewOf(session, steps);
  const question = openQuestion(view, steps);
  if (question === null) return [];
  const asked = `${session.itemDir}/${question.file}`;
  const answered = view.answered?.(question.file) === true;
  const ofDescription = changed && !kept;
  if (!(ofDescription && answered)) {
    const refuses = ofDescription
      ? holdsKeep(await editedSince(session))
      : undefined;
    const since = committedAt(session, question.file);
    const known = committedAnswers(session);
    const { taken, untaken } = answersTo(
      question,
      await commentsOf(session, asked),
      since,
      known,
      session.relative,
      refuses,
    );
    // Only a plan's question stops the run while nothing answers it. After a phase's, the walk
    // goes on to the station where the `keep` is taken, so it is not told as held.
    if (taken.length > 0 || question.file !== "plan.md") untaken.held = 0;
    const notes = untakenLines(untaken, since, question.file);
    sayUntaken(asked, notes, io);
    if (taken.length > 0) {
      await commitAnswers(session, question, asked, known, taken, io);
      return notes;
    }
    if (!answered) return notes;
  }
  // An answer an earlier run committed here without its push goes out before a paid attempt.
  try {
    pushItem(session);
  } catch (error) {
    throw new Error(
      `an answer to ${asked} is committed on ${session.branch.branch} at ${session.tip} in this clone only, and nothing was started: ${(error as Error).message}; the next run in this clone pushes it and goes on`,
    );
  }
  return [];
}

/**
 * Where the run would stop for a changed description (#163): takes the first `keep` by someone
 * listed, written since the last edit, as `takeAnswers()` takes an answer, and returns `taken`;
 * else what it did not take, for the stop. Throws as `takeAnswers()` does.
 */
async function takeKeep(
  session: ItemSession,
  io: StepIo,
): Promise<"taken" | { untaken: string[] }> {
  const question = descriptionQuestion(session.item.description);
  const asked = `the description of item ${session.item.ref}`;
  const since = await editedSince(session);
  const known = committedAnswers(session);
  const { taken, untaken } = answersTo(
    question,
    await commentsOf(session, asked),
    since,
    known,
    session.relative,
    onlyKeep,
  );
  const notes = untakenLines(untaken, since, question.file);
  sayUntaken(asked, notes, io);
  if (taken.length === 0) return { untaken: notes };
  // The question is answered once: one entry, however many comments say `keep`.
  await commitAnswers(session, question, asked, known, taken.slice(0, 1), io);
  return "taken";
}

function sayUntaken(asked: string, notes: readonly string[], io: StepIo): void {
  for (const note of notes) {
    io.stderr(`${PREFIX}: not taken as an answer to ${asked}: ${note}\n`);
  }
}

/** Where the run goes with an answer to the question in `file`, for the event. */
function goesTo(file: string): string {
  if (file === DESCRIPTION_FILE) {
    return "The run goes on with the requirements as taken, from where it stopped.";
  }
  return file === "plan.md"
    ? "The plan is written again with the answer, and reviewed."
    : "The plan is written again with the answer, as after a phase that sends the run back, and reviewed in a new round before the phase is attempted.";
}

/**
 * Commits the taken answers in `answers.md` with the record, pushes, and posts the event
 * `answer`. Throws when the commit or the push fails; after a failed push the event is posted
 * all the same, and says so.
 */
async function commitAnswers(
  session: ItemSession,
  question: Question,
  asked: string,
  known: readonly Answer[],
  taken: readonly Answer[],
  io: StepIo,
): Promise<void> {
  const { item, branch, itemDir, tracker } = session;
  const path = `${itemDir}/${ANSWERS_FILE}`;
  const content = answersText([...known, ...taken]);
  const answers = `${taken.length} ${taken.length === 1 ? "answer" : "answers"}`;
  writeOwnFile(session.repoDir, path, content, { repair: true });
  try {
    commitItem(
      session,
      [{ path, content }],
      `Take ${answers} to ${question.file} of item ${item.ref}`,
      io,
      PREFIX,
    );
  } catch (error) {
    throw new Error(
      `${path} could not be committed, so nothing was taken: ${(error as Error).message}; the next run takes it`,
    );
  }
  let unpushed: string | null = null;
  try {
    pushItem(session);
  } catch (error) {
    unpushed = `${answers} to ${asked} committed on ${branch.branch} at ${session.tip} in this clone only, and nothing was started: ${(error as Error).message}; the next run in this clone pushes it and goes on`;
  }
  try {
    await tracker.postEvent(
      item.ref,
      relativeContent(
        answerEvent(
          item,
          path,
          taken,
          goesTo(question.file),
          unpushed === null
            ? `${path} on ${branch.branch} holds the answer, pushed at ${session.tip}.`
            : `${path} holds the answer on ${branch.branch} at ${session.tip} in one clone only: the push failed, and this run ends. The next run in that clone pushes it and goes on.`,
        ),
        session.relative,
      ),
    );
  } catch (error) {
    io.stderr(
      `${PREFIX}: the event of the answer was not posted on item ${item.ref}: ${(error as Error).message}\n`,
    );
  }
  if (unpushed !== null) throw new Error(unpushed);
  io.stdout(
    `Answer: ${answers} to ${asked}, committed and pushed at ${session.tip}\n`,
  );
}

/** Pushes a kept description's entry an earlier run committed here and did not push. */
function pushKept(session: ItemSession): void {
  try {
    pushItem(session);
  } catch (error) {
    throw new Error(
      `the answer to the description of item ${session.item.ref} is committed on ${session.branch.branch} at ${session.tip} in this clone only, and nothing was started: ${(error as Error).message}; the next run in this clone pushes it and goes on`,
    );
  }
}

/** The orders on the item branch. Throws, saying what to do, for a file winch did not write. */
function committedOrders(session: ItemSession): FixOrder[] {
  if (!session.entered) return [];
  const path = `${session.itemDir}/${FIX_ORDERS_FILE}`;
  const entry = fileAt(session.repoDir, session.tip, path, session.env);
  if (entry.kind === "absent") return [];
  const orders = entry.kind === "file" ? readFixOrders(entry.content) : null;
  if (orders !== null) return orders;
  throw new Error(
    `${path} on ${session.branch.branch} is not as winch writes it, so winch cannot tell which rounds a person ordered, and nothing was started. Put the version of winch's last commit of it back (git log -- ${path} lists the commits), commit and push it, and start the run again`,
  );
}

/**
 * Makes the working tree's `fix-orders.md` the one the item branch holds, or none: an agent may
 * have written one, and an order is a person's, never an agent's.
 */
function keepOrders(session: ItemSession, io: StepIo): void {
  if (!session.entered) return;
  const path = `${session.itemDir}/${FIX_ORDERS_FILE}`;
  const orders = committedOrders(session);
  const text = orders.length === 0 ? null : fixOrdersText(orders);
  const absent =
    lstatSync(join(session.repoDir, path), { throwIfNoEntry: false }) ===
    undefined;
  const same =
    text === null
      ? absent
      : readOwnFile(session.repoDir, path)?.equals(Buffer.from(text)) === true;
  if (same) return;
  putOrders(session, orders);
  io.stderr(
    `${PREFIX}: ${path} in the working tree was not the one on ${session.branch.branch}, and is now\n`,
  );
}

/** Writes these orders into the working tree's `fix-orders.md`, or removes it for none. */
function putOrders(session: ItemSession, orders: readonly FixOrder[]): void {
  const path = `${session.itemDir}/${FIX_ORDERS_FILE}`;
  const text = orders.length === 0 ? null : fixOrdersText(orders);
  const now = readOwnFile(session.repoDir, path);
  if (text === null) {
    if (lstatSync(join(session.repoDir, path), { throwIfNoEntry: false })) {
      rmSync(join(session.repoDir, path), { recursive: true, force: true });
    }
    return;
  }
  if (now?.equals(Buffer.from(text))) return;
  writeOwnFile(session.repoDir, path, text, { repair: true });
}

/** Whether a time is in the second of `since` or later: hosts give times to the second. */
function notBefore(at: string, since: string): boolean {
  return Date.parse(at) >= Math.floor(Date.parse(since) / 1000) * 1000;
}

/**
 * Takes the order of a `/winch fix` comment on the item's pull request (#69): commits it in
 * `fix-orders.md` with the record and pushes, so the walk lets the fix of the last round and the
 * review after it past `limits.rounds`. Returns null when the run goes on (taken now, or by an
 * earlier start), else the exit code: a refused command gets one comment on the pull request and
 * starts nothing. Throws when the comments cannot be read, or the commit fails.
 */
async function takeFixOrder(
  session: ItemSession,
  steps: Readonly<Record<string, StepDefinition>>,
  id: string,
  io: StepIo,
): Promise<number | null> {
  const { item, branch, itemDir, host, repoDir, env } = session;
  const pullRequest = session.entered ? session.record.pullRequest : null;
  if (pullRequest === null) {
    io.stderr(
      `${PREFIX}: item ${item.ref} has no pull request in its record, so comment ${id} orders nothing\n`,
    );
    return 1;
  }
  let comments: Awaited<ReturnType<typeof host.commentsSince>>;
  try {
    comments = await host.commentsSince(pullRequest.id, ALL_COMMENTS);
  } catch (error) {
    throw new Error(
      `the comments of ${pullRequest.url} could not be read for the order of comment ${id}, so nothing was started: ${(error as Error).message}`,
    );
  }
  const comment = comments.find((candidate) => candidate.id === id);
  if (comment === undefined) {
    io.stderr(
      `${PREFIX}: comment ${id} is not on ${pullRequest.url}, the pull request of item ${item.ref}, so it orders nothing\n`,
    );
    return 1;
  }
  const command = fixCommandIn(comment.text);
  if (command === null) {
    io.stderr(
      `${PREFIX}: comment ${id} on ${pullRequest.url} does not start with /winch fix, so it orders nothing\n`,
    );
    return 1;
  }
  const path = `${itemDir}/${FIX_ORDERS_FILE}`;
  const orders = committedOrders(session);
  const known = orders.findIndex((order) => order.comment === id);
  if (known >= 0) {
    io.stdout(
      `Fix order: comment ${id} is taken already, as order ${known + 1} of ${path}; the run goes on\n`,
    );
    return null;
  }
  const refuse = async (why: string): Promise<number> => {
    const text = session.relative(why);
    try {
      await host.writeComment(pullRequest.id, refusalContent(id, text), null);
    } catch (error) {
      io.stderr(
        `${PREFIX}: the refusal was not written on ${pullRequest.url}: ${(error as Error).message}\n`,
      );
    }
    io.stderr(
      `${PREFIX}: the /winch fix of comment ${id} is refused: ${text}\n`,
    );
    return 1;
  };
  const state = await host.pullRequestState(pullRequest.id);
  const used = session.record.rounds.codeReview.length;
  const view = viewOf(session, steps);
  const facts = view.facts("review");
  // The commit the last review judged, as winch stamped it into review.md: not the commit that
  // holds review.md, which a later commit of the file alone would move past a change of code.
  const committedReview = fileAt(
    repoDir,
    session.tip,
    `${itemDir}/review.md`,
    env,
  );
  const reviewed =
    committedReview.kind === "file" && isUtf8(committedReview.content)
      ? (readBlock(committedReview.content.toString("utf8"))?.get("commit") ??
        null)
      : null;
  const why = orderRefusal({
    command,
    listed: isListed(comment.author, session.loaded.setup.tracker.allowed),
    pullRequest: pullRequestRefusal(
      state,
      pullRequest.url,
      defaultBranch(session.loaded),
    ),
    used,
    orders,
    stopped: session.record.stopped,
    beforeStop: !notBefore(comment.at, committedAt(session, RECORD_FILE)),
    moved:
      reviewed === null
        ? `${itemDir}/review.md on the item branch names no commit it judged in winch's block`
        : codeMoved(
            repoDir,
            { commit: reviewed, verdict: "request-changes" },
            session.tip,
            itemDir,
            env,
          ),
    open: facts?.round === used ? (facts.open ?? []) : [],
    branch: branch.branch,
  });
  if (why !== null || "malformed" in command || comment.author === null) {
    return refuse(why ?? "the comment has no author");
  }
  const order = takenOrder(
    used,
    { ...comment, author: comment.author },
    command,
    session.relative,
  );
  const content = fixOrdersText([...orders, order]);
  const before = session.tip;
  putOrders(session, [...orders, order]);
  commitItem(
    session,
    [{ path, content }],
    `Take the order of comment ${id} for one more round of item ${item.ref}`,
    io,
    PREFIX,
  );
  try {
    pushItem(session);
  } catch (error) {
    // The order is taken only when origin holds it: another start would not see it otherwise.
    const record = `${itemDir}/${RECORD_FILE}`;
    gitOrFail(
      repoDir,
      ["update-ref", `refs/heads/${branch.branch}`, before, session.tip],
      `cannot take the order back from ${branch.branch}`,
      env,
    );
    gitOrFail(
      repoDir,
      ["reset", "--quiet", "--", path, record],
      `cannot take the order back from the index`,
      env,
    );
    session.tip = before;
    putOrders(session, orders);
    const remote = runGit(
      repoDir,
      ["ls-remote", "origin", `refs/heads/${branch.branch}`],
      env,
    );
    const now = remote.ok ? remote.stdout.split(/\s/)[0] : undefined;
    if (now !== undefined && now !== branch.remoteTip) {
      return refuse(
        `a run of the item is going: ${branch.branch} moved on origin while the command was taken`,
      );
    }
    throw new Error(
      `the order of comment ${id} could not be pushed, so it was taken back and nothing was started: ${(error as Error).message}`,
    );
  }
  io.stdout(
    `Fix order: comment ${id} orders round ${used + 1} beyond limits.rounds: fix of round ${used} for ${order.findings.map((n) => `F${n}`).join(", ")}, then review round ${used + 1}; committed and pushed at ${session.tip}\n`,
  );
  return null;
}

/** What a fix of a round a person ordered gets besides its own inputs (#69). */
interface OrderInputs {
  named: number[];
  files: HandedFiles;
}

/**
 * The order of this code review round and the comments of listed authors on the pull request
 * since `review.md` was committed, the commands among them left out; null for a round nobody
 * ordered. Throws when the comments cannot be read: the fix would not know them.
 */
async function orderInputs(
  session: ItemSession,
  round: number | null,
): Promise<OrderInputs | null> {
  const order =
    round === null ? null : orderOf(committedOrders(session), round);
  const pullRequest = session.record.pullRequest;
  if (order === null || pullRequest === null) return null;
  const since = committedAt(session, "review.md");
  let comments: Awaited<ReturnType<typeof session.host.commentsSince>>;
  try {
    comments = await session.host.commentsSince(pullRequest.id, since);
  } catch (error) {
    throw new Error(
      `the comments of ${pullRequest.url} could not be read for the fix of the round a person ordered: ${(error as Error).message}`,
    );
  }
  const allowed = session.loaded.setup.tracker.allowed;
  const newer = commentsInput(
    comments.filter(
      (comment) =>
        isListed(comment.author, allowed) &&
        fixCommandIn(comment.text) === null,
    ),
    since,
    session.relative,
  );
  return {
    named: order.findings,
    files: {
      "fix-order.md": Buffer.from(orderInput(order)),
      ...(newer === null ? {} : { "comments.md": Buffer.from(newer) }),
    },
  };
}

/** The item as the run sees it: the record winch goes on from, and the committed files. */
function viewOf(
  session: ItemSession,
  steps: Readonly<Record<string, StepDefinition>>,
  binding: BindingView | null = null,
): ItemView {
  const committed = (name: string): Buffer | null => {
    // Before the take the item has no branch of its own: a folder the default branch holds is
    // an earlier take's (isTaken in src/step.ts), and nothing of it counts.
    if (!session.entered) return null;
    const entry = fileAt(
      session.repoDir,
      session.tip,
      `${session.itemDir}/${name}`,
      session.env,
    );
    return entry.kind === "file" ? entry.content : null;
  };
  return {
    record: session.record,
    limits: session.loaded.setup.limits,
    binding,
    committed,
    answered: (file) => {
      const content = session.entered ? committed(file) : null;
      return (
        content !== null &&
        answersQuestion(committedAnswers(session), file, content, () =>
          committedAt(session, file),
        )
      );
    },
    ordered: (round) => orderOf(committedOrders(session), round) !== null,
    facts: (step, phase) => {
      const definition = stepDefinition(step, steps);
      if (definition?.read === undefined) return null;
      if (definition.artifact.includes("{phase}") && phase === undefined) {
        return null;
      }
      const content = committed(artifactFor(definition, phase).artifact);
      return content === null
        ? null
        : definition.read(
            content,
            committed("requirements.md"),
            (round) =>
              orderOf(committedOrders(session), round)?.findings ?? null,
          );
    },
  };
}
