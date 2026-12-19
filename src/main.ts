import { publishReview } from "./binding.ts";
import {
  checkSetup,
  type Env,
  formatterWarnings,
  placeFromEnv,
} from "./check.ts";
import { closeItem } from "./close.ts";
import { defaultLaunchers } from "./launch/adapters.ts";
import { handBack, reproduce } from "./review-run.ts";
import { type RunContext, type RunOptions, runItem } from "./run.ts";
import { loadSetup } from "./setup.ts";
import { STATION_NAMES, type StationName } from "./stations.ts";
import { defaultHost, runStep } from "./step.ts";
import { VERSION } from "./version.ts";
import { withoutCommands } from "./workflow-commands.ts";

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** What a command may read from its surroundings; tests pass their own. */
export interface Context extends RunContext {
  cwd: string;
  env: Env;
}

const USAGE = `Usage: winch [options]
       winch check
       winch step <step> <item-ref>
       winch run <item-ref>
       winch run <item-ref> --fix-comment <comment-id>
       winch run <item-ref> --until <station>
       winch run <item-ref> --wait-checks
       winch publish-review <item-ref> <review-file>
       winch reproduce <item-ref> <output-file>
       winch hand-back <item-ref> <output-file>
       winch close <item-ref>

Commands:
  check      Show every profile the steps would use in this place (local,
             or CI when GITHUB_ACTIONS or CI is set) and whether each can
             start without a human; exits non-zero with the reasons when one
             cannot
  step       Run one step for one item in a fresh agent process. An item
             not taken yet is taken first, as winch run takes it: refused
             without the ready signal, stopped for a person when a field the
             setup requires is missing, else requirements.md is written once
             into .winch/items/<ref>-<slug>/ on the branch winch/<ref>-<slug>,
             committed and pushed. Then: start the agent on the step's skill
             with the committed requirements, check the step's artifact,
             record the attempt in .winch-metrics/journal.jsonl (on CI also
             on the branch winch-metrics of origin), commit and push the
             branch and write the comments (the pull request is
             opened by winch run after the last phase); exits 0 only when
             the step completed and was published. Steps: plan (writes plan.md);
             plan-review (writes plan-review.md), phase (writes phases/<n>.md
             and commits the phase's change when its checks pass), review
             (writes review.md, committed only when it asks for changes) and fix
             (writes Decision: lines into review.md and commits its change when
             its checks pass) run only in winch run, which gives their round and
             phase
  run        Run the steps of one item one after another, each as winch
             step runs it, going on from the last commit on the item's
             branch; needs limits.rounds and limits.fix-attempts in the
             setup. Exits 0 when a review approved or, with a binding
             review on CI, when the run waits for its published verdict;
             1 when the run was
             refused, stopped for a person (an event comment on the item, the
             needs-human signal, and once the item is taken the record with
             the stop pushed) or failed; 3 when it stopped because the
             GitHub token is running out or is not accepted any more, after
             a station this start finished and pushed (1 when it finished
             none). WINCH_TOKEN_EXPIRES_AT gives the token's end, a UTC time
             such as 2026-12-14T10:00:00Z; without it winch knows no end. A
             run that nothing stops takes the
             item, plans, reviews the plan, carries out its phases, opens
             the pull request, has the change reviewed, answers each
             request for changes with a fix that is reviewed again, and
             ends with exit 0 on an approve. --fix-comment names a
             /winch fix comment on the item's pull request: after a stop on
             the round limit of the code review it orders one more round;
             a command winch refuses gets one comment there and exit 1,
             and nothing starts. Exits 5 in place of 0 when the run waits
             for the verdict of the committed review.md to be published
             again: it stood on an earlier commit, and winch's commits
             since moved the pull request's head past it.
             --wait-checks takes no value: with merge: auto and a binding
             approve, when the required checks are the only condition
             missing and one is still running or has not reported, the run
             writes nothing, merges nothing and exits 6; any other case
             ends as without it. winch does not sleep: a caller calls
             again.
             --until names a station (take, plan, plan-review, phase,
             pull-request, review, fix): the run ends before it would start
             that station, commits nothing for it and exits 4; the next run
             goes on from the branch. The options may be given together
  publish-review
             On CI with reviewer.weight.ci: binding, publish the verdict of
             a review.md the review step stamped as a native review of the
             item's pull request under the identity of GITHUB_TOKEN, after
             checking that the pull request is open into the default
             branch, that its head is the code reviewed and, for an
             approve, that no reserved place changed; an approval whose
             pull request changed meanwhile is dismissed; exits 0 only
             when the review stands
  reproduce  On CI, in a checkout of the commit that holds the review's
             run-request.md, with no credential in the environment and
             none git would use (refused, naming it, when there is one):
             write the request's files, run each of its
             commands (300 s each, the last 16 KiB of output kept,
             without GITHUB_ENV, GITHUB_OUTPUT, GITHUB_PATH, GITHUB_STATE,
             GITHUB_STEP_SUMMARY and BASH_ENV) and write their output to
             <output-file>; exits 0 when they ran,
             whatever their exit codes, 1 when it refused or failed
  hand-back  Commit the output winch reproduce wrote as run-result.md on
             the item branch and push it, so the next attempt of the
             review round gets it; a missing or malformed <output-file> is
             handed back as runs that did not happen, a missing one with
             why from WINCH_REPRODUCE_RESULT (failure, cancelled or
             skipped); exits 0 when the result is on origin, 1 when no
             runs are pending or it failed
  close      After the item's pull request was merged: mark the item on origin
             as closed by the merge, link the pull request, close the item,
             clear needs-human, leave one comment on the pull request, and
             read the required checks of the merge commit; a failed one opens
             one bug item and posts one notice on the item. Can be run again:
             it adds only what is missing. Exits 0 when nothing is left to do,
             also when a failed check was reported, and when the pull request
             was closed without a merge, which changes nothing; 1 when the
             pull request is open, or something was refused or failed; 3 when
             the checks, or another call at work, are not finished yet, or a
             check failed and the code host does not list winch's own comment
             yet: run it again later

Options:
  --version  Print the version and exit
  --help     Print this help and exit
`;

export async function run(
  args: readonly string[],
  given: Io,
  context: Context = { cwd: process.cwd(), env: process.env },
): Promise<number> {
  const [first, ...rest] = args;
  // Text from outside (an item, a comment, an agent's words) reaches stderr; the runner of
  // GitHub Actions would read a line of it that starts with :: as a workflow command (#76).
  const io: Io = {
    stdout: given.stdout,
    stderr: withoutCommands(given.stderr),
  };
  if (args.length === 1 && first === "--version") {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  // Wherever it stands, so that `winch step plan --help` never runs a step for an item
  // called --help.
  if (args.includes("--help")) {
    io.stdout(USAGE);
    return 0;
  }
  if (first === "run") return runCommand(rest, io, context);
  // An item reference or a step name never starts with a dash: such an argument is an option
  // winch does not have.
  if (rest.some((arg) => arg.startsWith("-"))) {
    io.stderr(USAGE);
    return 2;
  }
  if (args.length === 1 && first === "check") {
    return check(io, context);
  }
  if (args.length === 3 && first === "step") {
    return runStep(args[1] ?? "", args[2] ?? "", io, context);
  }
  if (args.length === 3 && first === "publish-review") {
    return publishReview(args[1] ?? "", args[2] ?? "", io, {
      cwd: context.cwd,
      env: context.env,
      host: context.host ?? defaultHost(context),
    });
  }
  if (args.length === 3 && first === "reproduce") {
    return reproduce(args[1] ?? "", args[2] ?? "", io, context);
  }
  if (args.length === 3 && first === "hand-back") {
    return handBack(args[1] ?? "", args[2] ?? "", io, context);
  }
  if (args.length === 2 && first === "close") {
    return closeItem(args[1] ?? "", io, context);
  }
  io.stderr(USAGE);
  return 2;
}

/**
 * `winch run <item-ref>`, then each option at most once, in any order, with its value: never
 * empty and never starting with a dash.
 */
function runCommand(
  rest: readonly string[],
  io: Io,
  context: Context,
): Promise<number> | number {
  const [ref, ...pairs] = rest;
  if (ref === undefined || ref.startsWith("-")) {
    io.stderr(USAGE);
    return 2;
  }
  const options: RunOptions = {};
  for (let at = 0; at < pairs.length; at += 2) {
    const name = pairs[at] ?? "";
    // --wait-checks takes no value (#176).
    if (name === "--wait-checks" && options.waitChecks === undefined) {
      options.waitChecks = true;
      at -= 1;
      continue;
    }
    const value = pairs[at + 1] ?? "";
    if (value === "" || value.startsWith("-")) {
      io.stderr(USAGE);
      return 2;
    }
    if (name === "--fix-comment" && options.fixComment === undefined) {
      options.fixComment = value;
    } else if (name === "--until" && options.until === undefined) {
      if (!isStation(value)) {
        io.stderr(
          `winch run: --until names ${value}, which is no station; the stations are ${STATION_NAMES.join(", ")}\n`,
        );
        return 2;
      }
      options.until = value;
    } else {
      io.stderr(USAGE);
      return 2;
    }
  }
  return runItem(ref, io, context, options);
}

function isStation(name: string): name is StationName {
  return (STATION_NAMES as readonly string[]).includes(name);
}

function check(io: Io, context: Context): number {
  let loaded: ReturnType<typeof loadSetup>;
  try {
    loaded = loadSetup(context.cwd, { env: context.env });
  } catch (error) {
    io.stderr(`winch check: ${(error as Error).message}\n`);
    return 1;
  }
  const result = checkSetup(
    loaded,
    placeFromEnv(context.env),
    context.env,
    context.launchers ?? defaultLaunchers(),
  );
  let warnings: string[];
  try {
    warnings = formatterWarnings(context.cwd, loaded, context.env);
  } catch (error) {
    io.stderr(`winch check: ${(error as Error).message}\n`);
    return 1;
  }
  io.stdout(`${[...result.lines, ...warnings].join("\n")}\n`);
  if (result.failures.length === 0) return 0;
  for (const failure of result.failures) io.stderr(`winch check: ${failure}\n`);
  return 1;
}
