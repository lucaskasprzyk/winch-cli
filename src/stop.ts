// The one stop of `winch run`, whatever stops it: the record with `stopped` committed with what
// the last step left and pushed, one event comment on the item, the `needs-human` signal, then the
// exit code.
// docs/architecture.md, "The stop", says why the acts come in this order.

import { COMMAND_TO_COPY } from "./answers.ts";
import type { Field, Section } from "./content/model.ts";
import { DESCRIPTION_STOP } from "./description-change.ts";
import { readyCommandContent } from "./fix-order.ts";
import { TOKEN_STOP } from "./github/token.ts";
import { roundRefusal } from "./limits.ts";
import { relativeContent } from "./machine-paths.ts";
import type { FileToCommit } from "./publish.ts";
import { HUMAN_STOP, PHASE_STOP } from "./stations.ts";
import { commitItem, type ItemSession, pushItem, type StepIo } from "./step.ts";
import type { EventContent, Tracker } from "./tracker/contract.ts";

export type StopKind = "question" | "run-stopped";

/** Why the run stops, as the caller knows it. */
export interface StopCause {
  /** `question` for a question to a person, `run-stopped` otherwise. */
  kind: StopKind;
  /** The code that goes into `stopped.reason`. */
  reason: string;
  /** The step (or winch's action) that was refused or stopped. */
  step: string;
  /** The round of the step's review loop, or null. */
  round: number | null;
  /** For a person: what stopped the run. */
  what: string;
  /** For a person: what makes the cause go away, so that the next `winch run` goes on. */
  resume: string;
  /** What the last step left, committed with the record. */
  files?: readonly FileToCommit[];
  /**
   * Set when the next run takes an answer to the question from a comment on the item (#65), once
   * the question is on origin. `untaken` says which comments with the command were not taken.
   */
  takesAnswer?: { untaken: readonly string[] };
  /** The exit code of the run; 1 unless the cause says otherwise. */
  code?: number;
  /**
   * For the stop on the round limit of the code review: the findings of its last round that are
   * open. The stop also writes on the pull request the command that orders one more round
   * (#69), with these numbers filled in.
   */
  open?: readonly number[];
}

/**
 * The exit code of a stop for the token after a station this start finished and pushed (#94):
 * another start with a new token goes on, and no person has to decide anything first. A start
 * that finished none exits 1, so a step that never fits is not started again without end.
 */
export const TOKEN_EXIT = 3;

const PREFIX = "winch run";

/**
 * An action's failure that says itself what makes it go away, for the stop's "How to resume";
 * any other error an action throws gets the general sentence.
 */
export class ActionError extends Error {
  override name = "ActionError";
  readonly resume: string;

  constructor(message: string, resume: string) {
    super(message);
    this.resume = resume;
  }
}

/**
 * Stops the run. The commit and the push come first because they are what the next run reads;
 * the comment and the signal tell a person. Each act that fails is said on stderr and in the
 * comment, and does not keep the others from happening; the exit code is the cause's (1, but for
 * `TOKEN_EXIT`) whatever fails. A stop with `TOKEN_EXIT` sets no `needs-human`: on CI the job
 * `resume` starts the next run, and the job `resume-failed` sets the signal when it cannot.
 * Only for an item that is taken: before the take there is no branch to commit on, and the take
 * stops on its own, without a commit (src/take.ts).
 */
export async function stopRun(
  session: ItemSession,
  cause: StopCause,
  done: readonly string[],
  io: StepIo,
): Promise<number> {
  if (!session.entered) {
    throw new Error(
      `internal error: a stop of item ${session.item.ref} before its take`,
    );
  }
  const { item, branch } = session;
  const at = shown(cause.step, cause.round);
  io.stderr(
    `${PREFIX}: stopped at ${at} for item ${item.ref}: ${cause.what}\n`,
  );
  session.record.stopped = {
    reason: cause.reason,
    step: cause.step,
    round: cause.round,
  };
  const failed: string[] = [];
  let recorded: string;
  try {
    commitItem(
      session,
      cause.files ?? [],
      `Stop the run of item ${item.ref} at ${at}: ${cause.reason}`,
      io,
      PREFIX,
    );
    try {
      pushItem(session);
      recorded = `The record with the stop is committed on ${branch.branch} and pushed, at ${session.tip}.`;
    } catch (error) {
      recorded = `The record with the stop is committed on ${branch.branch} at ${session.tip} in this clone only; the next run pushes it.`;
      failed.push(`The push failed: ${(error as Error).message}`);
    }
  } catch (error) {
    recorded = `The record with the stop is only in the working tree of this clone; the next run there commits it.`;
    failed.push(`The commit failed: ${(error as Error).message}`);
  }
  for (const line of failed) io.stderr(`${PREFIX}: ${line}\n`);

  await tellPerson(
    session.tracker,
    item.ref,
    relativeContent(
      stopEvent(
        session,
        // A question that is not on origin would not be found by the run that reads the answer.
        failed.length === 0 ? cause : { ...cause, takesAnswer: undefined },
        done,
        recorded,
        failed,
      ),
      session.relative,
    ),
    io,
    PREFIX,
    cause.code !== TOKEN_EXIT,
  );
  const pullRequest = session.record.pullRequest;
  if (
    cause.open !== undefined &&
    cause.round !== null &&
    pullRequest !== null
  ) {
    try {
      await session.host.writeComment(
        pullRequest.id,
        readyCommandContent(
          cause.round,
          cause.open,
          session.loaded.setup.tracker.allowed,
        ),
        null,
      );
    } catch (error) {
      io.stderr(
        `${PREFIX}: the command for one more round was not written on ${pullRequest.url}: ${(error as Error).message}; the next run that stops writes it\n`,
      );
    }
  }
  return cause.code ?? 1;
}

/**
 * The two acts of a stop that tell a person: one event comment on the item, then the
 * `needs-human` signal, which `signal: false` leaves out. Each that fails is said on stderr and
 * does not keep the other from happening; the next stop does both again.
 */
export async function tellPerson(
  tracker: Tracker,
  ref: string,
  event: EventContent,
  io: StepIo,
  prefix: string,
  signal = true,
): Promise<void> {
  try {
    await tracker.postEvent(ref, event);
  } catch (error) {
    io.stderr(
      `${prefix}: the stop was not posted on item ${ref}: ${(error as Error).message}; the next run that stops posts it\n`,
    );
  }
  if (!signal) return;
  try {
    await tracker.setSignal(ref, "needs-human");
  } catch (error) {
    io.stderr(
      `${prefix}: needs-human was not set on item ${ref}: ${(error as Error).message}; the next run that stops sets it\n`,
    );
  }
}

function shown(step: string, round: number | null): string {
  return round === null ? step : `${step} (round ${round})`;
}

/** The event comment of a stop: what was done, what failed, who it goes to, how to resume. */
export function stopEvent(
  session: ItemSession,
  cause: StopCause,
  done: readonly string[],
  recorded: string,
  failed: readonly string[],
): EventContent {
  const { item, branch } = session;
  const fields: Field[] = [
    { name: "Stopped at", value: shown(cause.step, cause.round) },
    { name: "Reason", value: cause.reason },
    { name: "Branch", value: branch.branch },
  ];
  return {
    kind: cause.kind,
    title: item.title,
    fields,
    sections: [
      {
        heading: "What was done",
        lines: [
          done.length === 0
            ? "This run finished no step before it stopped."
            : `This run finished: ${done.join(", ")}.`,
          recorded,
        ],
      },
      { heading: "What failed", lines: [...cause.what.split("\n"), ...failed] },
      {
        heading: "Who it goes to",
        lines: [
          cause.kind === "question"
            ? "Whoever can answer the question for this item."
            : "Whoever started the run.",
        ],
      },
      {
        heading: "How to resume",
        lines: [
          cause.resume,
          `Then run winch run ${item.ref} again: it goes on from the last commit on ${branch.branch}, ${resumeEnd(cause.reason)}`,
        ],
      },
      ...(cause.takesAnswer === undefined
        ? []
        : [
            ...(cause.takesAnswer.untaken.length === 0
              ? []
              : [
                  {
                    heading: "Not taken as an answer before this stop",
                    lines: [...cause.takesAnswer.untaken],
                  },
                ]),
            answerSection(session, cause),
          ]),
    ],
  };
}

/** How to answer on the item; the command is the comment's last line, to copy. */
function answerSection(session: ItemSession, cause: StopCause): Section {
  const { limits, tracker } = session.loaded.setup;
  if (cause.reason === DESCRIPTION_STOP) {
    return {
      heading: "Or answer here",
      lines: [
        `To go on with the requirements as taken, write a new comment on item ${session.item.ref} that is the command below, and run winch run ${session.item.ref} again. It counts from someone tracker.allowed in .winch/setup.yaml on the default branch lists, and this question takes only keep, in any letter case; any other text is not taken.`,
        ...(tracker.allowed.length === 0
          ? [
              "That list is empty now, so no answer is taken from a comment until it names someone.",
            ]
          : []),
        "/winch answer keep",
      ],
    };
  }
  const back = cause.reason === PHASE_STOP;
  const noRound = back
    ? roundRefusal(session.record, limits, "planReview")
    : null;
  return {
    heading: "Or answer here",
    lines: [
      `Write a new comment on item ${session.item.ref} that starts with the command below, with your answer in place of the placeholder, and run winch run ${session.item.ref} again. It counts from someone tracker.allowed in .winch/setup.yaml on the default branch lists.`,
      ...(tracker.allowed.length === 0
        ? [
            "That list is empty now, so no answer is taken from a comment until it names someone.",
          ]
        : []),
      back
        ? "Such an answer sends the item back to plan instead: the plan is written again with it, and takes one more round of plan review before the phase is attempted."
        : "The plan is then written again with the answer, and reviewed.",
      ...(noRound === null
        ? []
        : [
            `No round is left for that review: ${noRound}. Raise limits.rounds in .winch/setup.yaml on the default branch first, or the next run takes the answer and stops at plan.`,
          ]),
      COMMAND_TO_COPY,
    ],
  };
}

/**
 * What the next run does about the stop. Two stops are not asked again: nothing winch reads says
 * whether a phase's stop or a condition a person checks was answered.
 */
function resumeEnd(reason: string): string {
  if (reason === PHASE_STOP) {
    return "and attempts the phase again from its start, whether or not anything was changed.";
  }
  if (reason === HUMAN_STOP) {
    return "and goes on with the phase after it: winch does not record that a person checked a condition.";
  }
  if (reason === TOKEN_STOP) {
    return "and stops again when the new token ends before the next station can.";
  }
  return "and stops again while the cause still holds.";
}
