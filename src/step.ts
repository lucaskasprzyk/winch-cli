import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join, relative } from "node:path";
import { requiredChecksText } from "./binding.ts";
import { stampBlock, withoutBlock } from "./block.ts";
import {
  type BoundaryAt,
  decisionsOnly,
  mayChange,
  outOfBounds,
} from "./boundary.ts";
import {
  type ChangedPath,
  changedSince,
  forBoundary,
  listChanges,
  patchBetween,
  pathKey,
  putBack as putPathsBack,
  removePath,
  stateAt,
  treeOf,
  treeWith,
} from "./change.ts";
import {
  launcherFailure,
  lookup,
  placeFromEnv,
  startFailure,
} from "./check.ts";
import {
  type ChecksResult,
  checksEnv,
  checksText,
  verdict as checkVerdict,
  runChecks,
} from "./checks.ts";
import {
  type CompletenessResult,
  checkCompleteness,
  completenessText,
  dropSections,
  humanConditions,
  phaseCount,
  resultOf,
  stampVision,
} from "./completeness.ts";
import {
  OwnFileError,
  ownFileIntact,
  ownPathProblem,
  readOwnFile,
  readRegularFile,
  writeOwnFile,
} from "./files.ts";
import {
  type Env,
  fileAt,
  gitOrFail,
  gitQuiet,
  repositoryRoot,
} from "./git.ts";
import type { CodeHost } from "./host/contract.ts";
import { GitHubHost } from "./host/github.ts";
import {
  gatherInputs,
  type HandedFiles,
  type HandOver,
  inputLines,
  TemporaryDirs,
  writeInputDir,
} from "./inputs.ts";
import {
  enterItemBranch,
  type FoundBranch,
  findItemBranch,
  type ItemBranch,
  isAncestor,
  REQUIREMENTS_FILE,
  type SetAsideFile,
  safeRef,
} from "./item-branch.ts";
import { defaultLaunchers } from "./launch/adapters.ts";
import type { LaunchAdapter, LaunchResult } from "./launch/contract.ts";
import { BUDGET_STOP, budgetRefusal } from "./limits.ts";
import {
  type MachinePaths,
  machinePathPlaces,
  machinePaths,
  machinePathText,
  type Relative,
  relativeBytes,
  replaceMachinePaths,
} from "./machine-paths.ts";
import {
  DEFAULT_JOURNAL,
  defaultJournalPath,
  type Place,
  recordEnd,
  recordStart,
} from "./metrics.ts";
import {
  collectRecords,
  itemJournal,
  type JournalAt,
  writeJobSummary,
} from "./metrics-branch.ts";
import { type ItemJournal, metricsContent } from "./metrics-comment.ts";
import {
  agentText,
  CHECKS_SECTION,
  checksFailure,
  checksReport,
  type PhaseStop,
  stampChecks,
} from "./phase.ts";
import { reviewCheckText } from "./plan-review.ts";
import {
  commitFiles,
  commitTree,
  type FileToCommit,
  machinePathsToPush,
  type PushCheck,
  pushBranch,
  stateContent,
} from "./publish.ts";
import {
  countAttempt,
  type ExecutionRecord,
  emptyRecord,
  type PhaseRecord,
  parseRecord,
  RECORD_FILE,
  RecordError,
  RecordVersionError,
  type ReviewLoop,
  serializeRecord,
} from "./record.ts";
import { advisoryContent, itemDiff } from "./review.ts";
import {
  announceRequest,
  answers,
  blockRound,
  checkRunRequest,
  REQUEST_FILE,
  RESULT_FILE,
} from "./review-run.ts";
import {
  bindingReview,
  formatAccount,
  type LoadedSetup,
  loadSetupFromRemote,
  type ResolvedProfile,
  resolveProfile,
  SETUP_PATH,
} from "./setup.ts";
import { refusalEvent, startRefusal } from "./start-permission.ts";
import {
  type ArtifactFacts,
  artifactFor,
  attemptTools,
  requestStep,
  STEPS,
  type StepDefinition,
  type StepInputs,
  type StepRules,
  skillText,
  stepDefinition,
  stepInputs,
  stepRules,
  withheldCheckLine,
  withoutShell,
  withRunRequest,
} from "./steps.ts";
import { sendTake, takeItem } from "./take.ts";
import type { Item, Tracker } from "./tracker/contract.ts";
import { type FetchLike, GitHubTracker } from "./tracker/github.ts";
import {
  clearUnfinished,
  keepUnfinished,
  REFUSED_ARTIFACT,
  readUnfinished,
  unfinishedDir,
} from "./unfinished.ts";

export { ITEMS_DIR, REQUIREMENTS_FILE, slugify } from "./item-branch.ts";
/** Keeps the metrics journal out of every commit, whatever the repository ignores. */
export const JOURNAL_IGNORE = ".winch-metrics/.gitignore";

/** The classes of a failed step, stored as the failure cause of the attempt. */
export type FailureCause =
  | "launch-failed"
  | "agent-exit"
  | "agent-error"
  | "no-artifact"
  | "wrong-artifact"
  | "empty-artifact"
  | "stale-artifact"
  | "incomplete-plan"
  | "invalid-review"
  | "out-of-bounds"
  | "checks-failed"
  /** Red checks that no change of the phase can repair (`checksFailure()` in src/phase.ts). */
  | "checks-environment"
  /**
   * The phase's file does not let it count as done (`phaseStop()` in src/phase.ts: it says
   * `status: stop`, or holds no result winch can count): the attempt ends without its change, and
   * the journal records it as `blocked`, not as a failure.
   */
  | "phase-stop"
  /** The artifact still names a path of this machine after winch's replacement (#95). */
  | "machine-path"
  | "publish-failed"
  | "internal-error";

export interface StepIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface StepContext {
  cwd: string;
  env: Env;
  /** Builds the tracker adapter; defaults to the adapter the setup names. */
  tracker?: (loaded: LoadedSetup, repoDir: string) => Tracker;
  /** Builds the pull request adapter; defaults to GitHub for the repository origin names. */
  host?: (loaded: LoadedSetup, repoDir: string) => CodeHost;
  /** The fetch the default GitHub adapters use. */
  fetch?: FetchLike;
  /** Launch adapters by provider; defaults to the table in `src/launch/adapters.ts`. */
  launchers?: Readonly<Record<string, LaunchAdapter>>;
  /** The steps that can run, by name; defaults to `STEPS` in `src/steps.ts`. */
  steps?: Readonly<Record<string, StepDefinition>>;
  /** The clock the take dates the item's resources by; defaults to the system's. */
  now?: () => Date;
  /**
   * The replacement of the machine's paths; defaults to `replaceMachinePaths()`. A test hands one
   * that replaces nothing, to show that the check does not trust it (#95).
   */
  replacePaths?: typeof replaceMachinePaths;
}

/** What the caller knows of one attempt that the step's name does not say. */
export interface AttemptOptions {
  /** The phase the attempt works on, for a step whose row has a phase. */
  phase?: number;
  /** The review round the attempt belongs to, for a step whose row has a round. */
  round?: number;
  /**
   * The input files a later item produces (`checks.txt`, `failed-attempt.patch`,
   * `completeness.txt`, `diff.patch`), asked for once the item branch is entered.
   */
  handed?: (at: HandOver) => HandedFiles;
  /**
   * The review loop whose round `round` this attempt starts: winch adds the round to the
   * record's `rounds` unless the record holds it already (a review that is started again).
   */
  opens?: ReviewLoop;
  /**
   * Clears `stopped` in the record an attempt that completes writes: the run goes on past a
   * stop. An attempt that fails or is refused leaves `stopped` as it is.
   */
  clearStop?: boolean;
  /** For a plan written again because a phase's `## Stop` sent the run back: that phase. */
  backFrom?: number;
  /** Told where the item and its journal are, once the item branch is entered. */
  entered?: (at: JournalAt, itemDir: string) => void;
  /**
   * The findings a person's order names for this round beyond the limit (#69): the step's check
   * holds the attempt to them.
   */
  named?: readonly number[];
  /**
   * Asked every `TOKEN_POLL_MS` while the attempt runs: once it says true, the agent or the checks
   * are stopped as for a signal and the attempt ends as `token-end`. Left out, nothing is watched.
   */
  tokenShort?: () => boolean;
}

/** How often a running attempt asks whether the token's end is near. */
export const TOKEN_POLL_MS = 1000;

/** The step whose check is given the findings of a person's order, when there is one. */
function ordered(
  step: StepDefinition,
  named: readonly number[] | undefined,
): StepDefinition {
  const { check } = step;
  if (named === undefined || check === undefined) return step;
  return {
    ...step,
    check: (stamped, committed, round) =>
      check(stamped, committed, round, named),
  };
}

/**
 * How one call of the step ended, for `winch run`; `winch step` prints and exits by `code`
 * alone.
 */
export type StepOutcome =
  | {
      kind: "completed";
      code: 0;
      /**
       * The commit on the item branch that holds the attempt's artifact; null when the step
       * leaves its artifact uncommitted (`StepDefinition.uncommitted`).
       */
      commit: string | null;
      /** What the step's reader says of the artifact the attempt left; null without a reader. */
      facts: ArtifactFacts | null;
    }
  | { kind: "failed"; code: 1; cause: FailureCause; detail: string }
  /**
   * A plan with open questions: nothing committed; `detail` is the questions and `artifact`
   * the plan, with winch's `## Vision`, as the working tree holds it.
   */
  | { kind: "question"; code: 1; detail: string; artifact: Buffer }
  /**
   * A phase whose file stops it: nothing of its change is committed; `artifact` is the stamped
   * file for the run to commit, `detail` the text of its `## Stop` or what keeps its result from
   * counting (then `malformed` is set), and `back` whether it sends the run back to `plan`.
   */
  | {
      kind: "phase-stop";
      code: 1;
      back: boolean;
      malformed: boolean;
      detail: string;
      artifact: Buffer;
    }
  /** Refused before the attempt because the item's known cost reached `limits.budget-usd`. */
  | { kind: "refused"; code: 1; reason: string; detail: string }
  /**
   * No attempt started: an error before it (exit 1), or arguments that do not fit (exit 2);
   * `detail` is what stderr was told.
   */
  | { kind: "error"; code: 1 | 2; detail: string }
  | { kind: "interrupted"; code: number }
  /**
   * Stopped because less of the token was left than the reserve: the agent or the checks were
   * stopped as for a signal and the unfinished change was undone (it stays in
   * `failed-attempt.patch`); no signal ended winch.
   */
  | { kind: "token-end"; code: 1 };

/** An error the step reports before any attempt starts; it leaves no journal entry. */
class StepError extends Error {}

/** A record of a version this winch does not read; refused on every way a record is read. */
class UnreadableVersion extends StepError {}

/**
 * A start on CI that the setup does not allow, or a take that stopped for a person: already
 * reported, on stderr and on the item.
 */
class Refused extends Error {}

/** A step the budget refuses; `stopped` is already in the working tree's record. */
class OverBudget extends StepError {
  readonly reason: string;

  constructor(message: string, reason: string) {
    super(message);
    this.reason = reason;
  }
}

/** `winch step <step> <item-ref>`. Returns the exit code. */
export async function runStep(
  stepName: string,
  ref: string,
  io: StepIo,
  context: StepContext,
  options: AttemptOptions = {},
): Promise<number> {
  let item: { at: JournalAt; itemDir: string } | null = null as {
    at: JournalAt;
    itemDir: string;
  } | null;
  const { code } = await attemptStep(stepName, ref, io, context, {
    ...options,
    entered: (at, itemDir) => {
      item = { at, itemDir };
    },
  });
  if (item !== null) {
    await writeJobSummary(item.at, item.itemDir, io.stderr, "winch step");
  }
  return code;
}

/** One attempt of one step, as `winch step` runs it; says how it ended. */
export async function attemptStep(
  stepName: string,
  ref: string,
  io: StepIo,
  context: StepContext,
  options: AttemptOptions = {},
): Promise<StepOutcome> {
  const steps = context.steps ?? STEPS;
  const defined = stepDefinition(stepName, steps);
  if (defined === null) {
    const detail = `unknown step "${stepName}"; known: ${Object.keys(steps).join(", ")}`;
    io.stderr(`winch step: ${detail}\n`);
    return { kind: "error", code: 2, detail };
  }
  const row = stepInputs(stepName);
  const rules = stepRules(stepName);
  const position =
    row === null ? null : positionProblem(stepName, row, options);
  if (row === null || rules === null || position !== null) {
    const detail =
      position ??
      `the step ${stepName} has no row in ${row === null ? "STEP_INPUTS" : "STEP_RULES"}`;
    io.stderr(`winch step: ${detail}\n`);
    return { kind: "error", code: 2, detail };
  }
  // A row with a phase has one here: positionProblem() refused an attempt without it.
  const step = ordered(artifactFor(defined, options.phase), options.named);
  // Without these handlers a signal would end winch and leave the agent running on the clone:
  // the agent has a session of its own, so a terminal hangup reaches only winch.
  const stop = new Stop();
  for (const signal of STOP_SIGNALS) process.on(signal, stop.handle);
  const { tokenShort } = options;
  const watcher =
    tokenShort === undefined
      ? null
      : setInterval(() => {
          if (tokenShort()) stop.end();
        }, TOKEN_POLL_MS);
  const dirs = new TemporaryDirs();
  try {
    let prepared: Prepared;
    try {
      prepared = await prepare(
        stepName,
        step,
        row,
        rules,
        ref,
        context,
        options,
        dirs,
        io,
      );
    } catch (error) {
      // A refused run started nothing a signal could have stopped.
      if (error instanceof Refused) {
        return { kind: "error", code: 1, detail: error.message };
      }
      if (stop.signal !== null || stop.token) return stopped(stop, io);
      io.stderr(`winch step: ${(error as Error).message}\n`);
      if (error instanceof OverBudget) {
        return {
          kind: "refused",
          code: 1,
          reason: BUDGET_STOP,
          detail: error.reason,
        };
      }
      return { kind: "error", code: 1, detail: (error as Error).message };
    }
    const clears = step.fresh === true || step.previous === true;
    try {
      if (clears) {
        // After every refusal of prepare(), so a step that does not start leaves its artifact
        // where it was; inside this try, so a failure after the removal puts it back too.
        try {
          prepared.before = step.previous
            ? committedInPlace(prepared, step, context.env, io)
            : clearArtifact(
                prepared.repoDir,
                prepared.branch,
                prepared.itemDir,
                step,
                context.env,
                io,
              );
          // The request the item branch holds stands where the agent reads it, and nothing else.
          if (prepared.asks !== null) {
            prepared.before = committedInPlace(
              prepared,
              prepared.asks.step,
              context.env,
              io,
            );
          }
        } catch (error) {
          const detail = (error as Error).message;
          io.stderr(`winch step: ${detail}\n`);
          return { kind: "error", code: 1, detail };
        }
      }
      if (step.undoOutside) {
        // Without the tree as it stands now, what a check of the agent writes could not be put
        // back, and the next attempt would take it for the tree it starts from: no agent starts.
        try {
          prepared.beforeTree = treeWith(
            prepared.repoDir,
            prepared.branch.start,
            prepared.before,
            [],
            context.env,
          );
        } catch (error) {
          const detail = `the working tree as it stands before the agent could not be kept, so winch could not put back what the attempt changes outside the boundary of ${stepName}; no agent was started: ${(error as Error).message}`;
          io.stderr(`winch step: ${detail}\n`);
          return { kind: "error", code: 1, detail };
        }
      }
      const outcome = await attempt(
        stepName,
        step,
        prepared,
        io,
        context,
        stop,
      );
      return outcome.kind === "interrupted" && stop.token
        ? stopped(stop, io)
        : outcome;
    } finally {
      if (clears) restoreCleared(prepared, step, context.env, io);
      if (prepared.asks !== null) {
        restoreCleared(prepared, prepared.asks.step, context.env, io);
      }
    }
  } finally {
    // The one removal of the skill copy and the input directory, on every way out of the
    // attempt: completed, failed, interrupted, or ended while one of them was being filled.
    for (const problem of dirs.removeAll()) {
      io.stderr(`winch step: ${problem}\n`);
    }
    if (watcher !== null) clearInterval(watcher);
    for (const signal of STOP_SIGNALS) process.off(signal, stop.handle);
  }
}

/** The outcome of an attempt that a signal or the token's end stopped. */
function stopped(stop: Stop, io: StepIo): StepOutcome {
  const code = stop.report(io);
  return stop.token
    ? { kind: "token-end", code: 1 }
    : { kind: "interrupted", code };
}

/**
 * Why the phase and the round given do not fit the step's row, or null: a step whose row has
 * one needs it, as a whole number from 1, and a step whose row has none gets none.
 */
function positionProblem(
  stepName: string,
  row: StepInputs,
  options: AttemptOptions,
): string | null {
  for (const [key, has, value] of [
    ["phase", row.phase, options.phase],
    ["round", row.round, options.round],
  ] as const) {
    if (has === false && value !== undefined) {
      return `the step ${stepName} has no ${key}, but ${key} ${value} was given`;
    }
    if (has === "optional" && value === undefined) continue;
    if (
      has !== false &&
      !(Number.isSafeInteger(value) && (value as number) >= 1)
    ) {
      return value === undefined
        ? `the step ${stepName} needs its ${key} as a whole number from 1, and none was given: winch run gives it`
        : `the step ${stepName} needs its ${key} as a whole number from 1, got ${String(value)}`;
    }
  }
  return null;
}

/** The signals that end a step the way a person or a closing terminal means it. */
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** The first stop signal winch receives during a step, as an abort for the agent. */
class Stop {
  readonly controller = new AbortController();
  signal: NodeJS.Signals | null = null;
  /** Set when the token's end, not a signal, stopped the attempt. */
  token = false;

  /** Stops the attempt because the token's end is near. */
  end(): void {
    if (this.signal !== null || this.token) return;
    this.token = true;
    this.controller.abort();
  }

  readonly handle = (signal: NodeJS.Signals): void => {
    if (this.signal !== null || this.token) return;
    this.signal = signal;
    this.controller.abort();
  };

  /** Tells what happened and returns the exit code of a process ended by the signal. */
  report(io: StepIo): number {
    if (this.token) {
      io.stderr("winch step: stopped, the token's end is near\n");
      return 1;
    }
    const signal = this.signal ?? "SIGTERM";
    io.stderr(`winch step: stopped by ${signal}\n`);
    return 128 + (osConstants.signals[signal] ?? 15);
  }
}

/** The reason winch writes into `stopped` when a plan asks a question only a person can answer. */
export const QUESTION_STOP = "open-question";

/** One of winch's own files with the content winch holds for it. */
interface OwnFile {
  /** The directory `path` is relative to: the repository's, or the git directory's. */
  root: string;
  path: string;
  /** As stderr names it. */
  shown: string;
  content: Buffer;
}

/**
 * Where winch keeps the git blob id of the record it wrote last into the working tree: in the
 * working tree's git directory, which no commit carries and a checkout does not change.
 */
interface RecordTrace {
  /** The git directory of the working tree, absolute. */
  root: string;
  /** Relative to `root`, with `/` separators. */
  path: string;
  /** As stderr names it: relative to the repository root when it lies inside. */
  shown: string;
}

interface Prepared {
  repoDir: string;
  loaded: LoadedSetup;
  place: Place;
  resolved: ResolvedProfile;
  launcher: LaunchAdapter;
  tracker: Tracker;
  host: CodeHost;
  item: Item;
  branch: ItemBranch;
  /** Relative to the repository root, with `/` separators. */
  itemDir: string;
  /** The record as it was on the branch when the step started. */
  record: ExecutionRecord;
  /** The git blob id of `record` as winch writes it, which the trace names. */
  recordId: string;
  trace: RecordTrace;
  requirements: Buffer;
  skillDir: string;
  skillFile: string;
  skillVersion: string;
  inputDir: string;
  /** The lines of the prompt that name the input files and the ones that are missing. */
  inputLines: string[];
  /** The path of the vision file the attempt was given, or null when it got none. */
  vision: string | null;
  phase: number | null;
  round: number | null;
  stepName: string;
  rules: StepRules;
  /**
   * The paths that differed from the start commit before the agent started (winch's own files
   * left out), with what stood there: they are not the agent's change unless it changed them.
   * Always empty for a step that changes code, which starts only from a clean working tree.
   */
  before: ChangedPath[];
  /** Where, in the git directory, an unfinished attempt leaves files for the next one. */
  unfinished: string;
  clearStop: boolean;
  /**
   * For a step that judges the plan or names it in its block: the SHA-256 of `plan.md` when the
   * attempt started, which is the plan the item branch holds; null for any other step.
   */
  planSha256: string | null;
  /** The committed `plan.md` whose SHA-256 `planSha256` is; null with it. */
  plan: Buffer | null;
  backFrom: number | null;
  /**
   * For a step whose artifact winch checks: the artifact as the start commit holds it, as text,
   * with the machine's paths replaced as they are in the artifact it is compared with; null when
   * it holds none, or none that is UTF-8.
   */
  committedArtifact: string | null;
  /**
   * For a step that puts back what its attempt changes outside its boundary: the tree of the
   * start commit with the working tree's changes as they stood before the agent.
   */
  beforeTree: string | null;
  /**
   * The step runs on CI with `StepDefinition.hostChecks`: its agent gets no shell and gets the
   * pull request's required checks as `required-checks.txt`.
   */
  hostChecks: boolean;
  /**
   * The review counts toward the merge (`reviewer.weight.ci: binding`, #67): its verdict is
   * published as a native review by `winch publish-review`, so the attempt writes no advisory
   * comment.
   */
  binding: boolean;
  /**
   * On CI with `StepDefinition.asks`: the request the attempt may write (#75), with the request
   * the item branch holds at the start as text (null when none), and whether this round asked
   * already; null for any other attempt.
   */
  asks: {
    step: StepDefinition;
    committed: string | null;
    used: boolean;
  } | null;
  /** Where this machine keeps the clone and the home directory, for the check (#95). */
  paths: MachinePaths;
  /** The replacement of those paths. */
  relative: Relative;
}

async function prepare(
  stepName: string,
  step: StepDefinition,
  row: StepInputs,
  rules: StepRules,
  ref: string,
  context: StepContext,
  options: AttemptOptions,
  dirs: TemporaryDirs,
  io: StepIo,
): Promise<Prepared> {
  const { env } = context;
  const repoDir = repositoryRoot(context.cwd, env);
  // Before the agent exists, so nothing it does can choose the rules of its own run.
  const loaded = loadSetupFromRemote(repoDir, { env });
  const place = placeFromEnv(env);
  // On CI the reviewer may ask for runs instead of a verdict: the request is in its boundary.
  const mayAsk =
    place === "ci" && step.hostChecks === true && step.asks === true;
  const newTracker = () =>
    (context.tracker ?? defaultTracker(context))(loaded, repoDir);
  const newHost = () => (context.host ?? defaultHost(context))(loaded, repoDir);
  // On CI, who may start is the first question: only a setup that cannot be loaded and a
  // tracker that cannot be built or read come before it, because without them there is no
  // list to compare with or no item to post on. The profile, the account and the code host
  // come after, so they cannot keep a refusal off the item; the item branch, the journal, the
  // skill copy and the agent come after, so a refused run leaves only its comment.
  let opened: { tracker: Tracker; item: Item } | null = null;
  if (place === "ci") {
    const tracker = newTracker();
    opened = { tracker, item: await tracker.read(ref) };
    await refuseUnlessAllowed(stepName, opened.item, tracker, loaded, io);
  }
  const resolved = resolveProfile(loaded.setup, stepName, place);
  const { profile } = resolved;
  const launchers = context.launchers ?? defaultLaunchers();
  const launcher = lookup(launchers, profile.provider);
  if (launcher === undefined) {
    throw new StepError(
      launcherFailure(launchers, resolved.name, profile.provider) ?? "",
    );
  }
  const problem = startFailure(
    launcher,
    profile.provider,
    profile.account,
    place,
    env,
    process.platform,
  );
  if (problem !== null) {
    throw new StepError(
      `profile "${resolved.name}" (${formatAccount(profile.account)}) cannot start: ${problem}`,
    );
  }
  // What winch commits for a step that changes code rests on checks it saw pass.
  if (rules.checks && loaded.setup.checks.length === 0) {
    throw new StepError(
      `the step ${stepName} changes code, and winch commits its change only after the checks pass, but ${SETUP_PATH} on ${loaded.ref} at ${loaded.commit} lists no checks`,
    );
  }

  let tracker: Tracker;
  let host: CodeHost;
  let item: Item;
  if (opened === null) {
    tracker = newTracker();
    host = newHost();
    item = await tracker.read(ref);
  } else {
    ({ tracker, item } = opened);
    host = newHost();
  }
  if (item.closed) throw new StepError(`item ${item.ref} is closed`);
  // An item is taken once, by the same code `winch run` takes it with, before anything is made
  // for it; what the step is held to is the requirements.md that take committed.
  const located = itemSession(
    repoDir,
    env,
    loaded,
    tracker,
    host,
    item,
    context,
  );
  if (isTaken(located)) {
    await sendTake(located, io, "winch step");
  } else if ((await takeItem(located, io, "winch step")) === "stopped") {
    throw new Refused("the take stopped for a person");
  }

  // A plan step's artifact may be a plan winch judged and kept uncommitted (incomplete, or
  // with open questions): it is set aside for a move like winch's own files.
  const branch = enterItemBranch(repoDir, item, loaded.commit, env, {
    own: [
      REQUIREMENTS_FILE,
      RECORD_FILE,
      ...(step.plan ? [step.artifact] : []),
    ],
  });
  const itemDir = branch.folder;
  options.entered?.(
    { repoDir, item: item.ref, setup: loaded.setup, place, env },
    itemDir,
  );
  if (step.plan) putPlanBack(repoDir, branch, step.artifact, env, io);
  for (const path of [...ownPaths(itemDir), DEFAULT_JOURNAL]) {
    const unsafe = ownPathProblem(repoDir, path);
    if (unsafe !== null) {
      throw new StepError(`winch does not write ${path}: ${unsafe}`);
    }
  }
  const before = listChanges(repoDir, branch.start, env, notAgents(itemDir));
  // What an earlier attempt of a step whose every attempt writes its artifact anew left at that
  // path is removed before the agent starts (`clearArtifact()`), so it does not make the tree dirty.
  const dirty = step.fresh
    ? before.filter((change) => change.path !== `${itemDir}/${step.artifact}`)
    : before;
  if (rules.code && dirty.length > 0) {
    const shown = dirty
      .slice(0, 5)
      .map((change) => JSON.stringify(change.path));
    const more = dirty.length > 5 ? ` and ${dirty.length - 5} more` : "";
    throw new StepError(
      `the step ${stepName} changes code, so it starts only from a clean working tree, and ${branch.branch} has changes that are not winch's: ${shown.join(", ")}${more}; commit, stash or remove them first`,
    );
  }
  const judged =
    step.reviewsPlan || step.block?.includes("plan-sha256")
      ? committedPlan(
          stepName,
          step.reviewsPlan ? "judges" : "carries out",
          repoDir,
          branch,
          itemDir,
          env,
        )
      : null;
  const trace = recordTrace(repoDir, item, env);
  const record = readRecord(repoDir, branch, itemDir, item, trace, env, io);
  if (rules.commits === "change" && options.phase !== undefined) {
    phaseUnderWay(record, options.phase);
  }
  refuseOverBudget(
    stepName,
    options.round ?? null,
    record,
    loaded,
    repoDir,
    itemDir,
    trace,
    env,
  );
  if (options.opens !== undefined) {
    openRound(record, options.opens, options.round ?? 0);
  }
  // The committed file, written over whatever the working tree holds at its path: no step
  // writes the requirements again, and no agent's change to them lasts into the next attempt.
  const requirements = committedRequirements(repoDir, branch, itemDir, env);
  writeOwnFile(repoDir, `${itemDir}/${REQUIREMENTS_FILE}`, requirements);
  const recordText = serializeRecord(record);
  const recordId = blobId(repoDir, recordText, env);
  const untraced = writeRecord(
    repoDir,
    trace,
    `${itemDir}/${RECORD_FILE}`,
    recordText,
    env,
  );
  if (untraced !== null) throw new StepError(untraced);
  if (readOwnFile(repoDir, JOURNAL_IGNORE)?.toString() !== "*\n") {
    writeOwnFile(repoDir, JOURNAL_IGNORE, "*\n");
  }

  const left =
    step.fresh || step.previous
      ? leftBehind(repoDir, itemDir, step, before)
      : null;
  const committedArtifact =
    step.check === undefined
      ? null
      : committedText(
          repoDir,
          branch.start,
          `${itemDir}/${step.artifact}`,
          env,
        );
  // Compared with the attempt's artifact, whose paths are replaced: so are this one's.
  const comparedArtifact =
    committedArtifact === null ? null : located.relative(committedArtifact);
  const unfinished = unfinishedDir(
    item.ref,
    stepName,
    options.phase ?? null,
    options.round ?? null,
  );
  // A step that changes code takes back an unfinished attempt's change, so the files about that
  // attempt (`review-check.txt` of a fix among them) are kept for the next one, not read from
  // the working tree.
  const ownHandOver = step.plan
    ? planHandOver(step)
    : rules.code
      ? (): HandedFiles => readUnfinished(trace.root, unfinished)
      : step.check !== undefined
        ? checkHandOver(
            step,
            left === null ? null : relativeBytes(left, located.relative),
            comparedArtifact,
            options.round ?? null,
          )
        : null;
  const stepsOwn = step.diff
    ? (at: HandOver): HandedFiles => ({
        ...ownHandOver?.(at),
        "diff.patch": itemDiff(
          at.repoDir,
          {
            defaultRef: at.loaded.ref,
            defaultCommit: at.loaded.commit,
            branch: at.branch.branch,
            tip: at.branch.start,
            itemDir: at.branch.folder,
            item: at.item.ref,
          },
          env,
        ),
      })
    : ownHandOver;
  // What the caller hands joins what the step keeps for itself: a fix of a round a person
  // ordered gets the order and the comments, and still its last attempt's checks (#69).
  const fromCaller = options.handed;
  const handOver =
    fromCaller === undefined
      ? stepsOwn
      : (at: HandOver): HandedFiles => ({
          ...stepsOwn?.(at),
          ...fromCaller(at),
        });
  const hostChecks = place === "ci" && step.hostChecks === true;
  const asks = mayAsk
    ? requestAt(
        repoDir,
        branch,
        itemDir,
        step,
        before,
        options.round ?? null,
        env,
      )
    : null;
  const handed: HandedFiles = {
    ...(handOver?.({ repoDir, item, branch, loaded, requirements }) ?? {}),
    ...(hostChecks
      ? {
          "required-checks.txt": await requiredChecksFor(
            host,
            record,
            branch.start,
            item.ref,
          ),
        }
      : {}),
    ...(asks?.runs === undefined ? {} : { "runs.txt": asks.runs }),
  };
  if (asks !== null && asks.left !== null) {
    // What the last attempt left as its request, checked as if this attempt had written it.
    const problems = checkRunRequest(
      stampBlock(asks.left, [
        ["commit", branch.start],
        ["round", String(options.round ?? "")],
        ["profile", JSON.stringify(resolved.name)],
      ]),
      asks.committed,
    );
    if (problems.length > 0) {
      const text = reviewCheckText(REQUEST_FILE, problems);
      const earlier = handed["review-check.txt"];
      handed["review-check.txt"] = Buffer.from(
        earlier === undefined ? text : `${earlier.toString("utf8")}\n${text}`,
      );
    }
  }
  const inputs = gatherInputs(stepName, row, repoDir, loaded, handed, env);
  const text = skillText(step.skill);
  const { skillDir, skillFile } = skillCopy(dirs, step.skill, text);
  const { inputDir, written } = writeInputDir(dirs, inputs.files);
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  return {
    repoDir,
    loaded,
    place,
    resolved,
    launcher,
    tracker,
    host,
    item,
    branch,
    itemDir,
    record,
    recordId,
    trace,
    requirements,
    skillDir,
    skillFile,
    skillVersion: `${step.skill}@sha256:${hash}`,
    inputDir,
    inputLines: inputLines(inputDir, written, inputs.missing),
    vision: written.some((file) => file.name === "vision.md")
      ? loaded.setup.paths.vision
      : null,
    phase: options.phase ?? null,
    round: options.round ?? null,
    stepName,
    rules: mayAsk ? withRunRequest(rules) : rules,
    before,
    unfinished,
    clearStop: options.clearStop === true,
    planSha256: judged?.sha256 ?? null,
    plan: judged?.content ?? null,
    backFrom: options.backFrom ?? null,
    committedArtifact: comparedArtifact,
    beforeTree: null,
    hostChecks,
    binding:
      hostChecks &&
      step.advisory === true &&
      bindingReview(loaded.setup, place),
    asks:
      asks === null
        ? null
        : {
            step: requestStep(step),
            committed: asks.committed,
            used: asks.used,
          },
    paths: located.paths,
    relative: located.relative,
  };
}

/**
 * For a review on CI that may ask for runs (#75): the request the start commit holds, as text;
 * whether it is of this round (a round asks once); the output of its runs when the start commit
 * holds a `run-result.md` that answers it, for `runs.txt`; and the request an earlier attempt
 * left in the working tree, for `review-check.txt`.
 */
function requestAt(
  repoDir: string,
  branch: ItemBranch,
  itemDir: string,
  step: StepDefinition,
  before: readonly ChangedPath[],
  round: number | null,
  env: Env,
): {
  committed: string | null;
  used: boolean;
  runs?: Buffer;
  left: string | null;
} {
  const path = `${itemDir}/${REQUEST_FILE}`;
  const entry = fileAt(repoDir, branch.start, path, env);
  const committed =
    entry.kind === "file" && isUtf8(entry.content)
      ? entry.content.toString("utf8")
      : null;
  const used =
    committed !== null && round !== null && blockRound(committed) === round;
  const result = fileAt(
    repoDir,
    branch.start,
    `${itemDir}/${RESULT_FILE}`,
    env,
  );
  const runs =
    used &&
    entry.kind === "file" &&
    result.kind === "file" &&
    answers(result.content, entry.content)
      ? result.content
      : undefined;
  const leftBytes = leftBehind(repoDir, itemDir, requestStep(step), before);
  const left =
    leftBytes !== null && isUtf8(leftBytes) ? leftBytes.toString("utf8") : null;
  return { committed, used, left, ...(runs === undefined ? {} : { runs }) };
}

/**
 * `required-checks.txt` of a review on CI. Without the pull request, or without the host's
 * answer, no agent starts: a review on CI has no other evidence of what was run.
 */
async function requiredChecksFor(
  host: CodeHost,
  record: ExecutionRecord,
  commit: string,
  ref: string,
): Promise<Buffer> {
  const pullRequest = record.pullRequest;
  if (pullRequest === null) {
    throw new StepError(
      `on CI the review is given the required checks of the pull request for the commit it judges, and the record of item ${ref} holds no pull request`,
    );
  }
  try {
    return await requiredChecksText(host, pullRequest, commit);
  } catch (error) {
    throw new StepError(
      `on CI the review is given the required checks of ${pullRequest.url} for ${commit}, and the code host could not give them, so no agent starts: ${(error as Error).message}`,
    );
  }
}

/** A file as a commit holds it, as text; null when the commit holds none, or none that is UTF-8. */
function committedText(
  repoDir: string,
  commit: string,
  path: string,
  env: Env,
): string | null {
  const entry = fileAt(repoDir, commit, path, env);
  return entry.kind === "file" && isUtf8(entry.content)
    ? entry.content.toString("utf8")
    : null;
}

/**
 * The plan a step that judges the plan judges, or that a phase carries out, with its SHA-256: the
 * `plan.md` the item branch holds at the attempt's start, which the working tree must hold too,
 * since the agent reads it there.
 */
function committedPlan(
  stepName: string,
  verb: string,
  repoDir: string,
  branch: ItemBranch,
  itemDir: string,
  env: Env,
): { sha256: string; content: Buffer } {
  const path = `${itemDir}/plan.md`;
  const committed = fileAt(repoDir, branch.start, path, env);
  if (committed.kind !== "file") {
    throw new StepError(
      `the step ${stepName} ${verb} the committed plan, and ${branch.branch} at ${branch.start} holds no ${path}`,
    );
  }
  const here = readArtifact(repoDir, path, null).content;
  if (here === null || !here.equals(committed.content)) {
    throw new StepError(
      `the step ${stepName} ${verb} the committed plan, and ${path} in the working tree is not the one ${branch.branch} holds at ${branch.start}; commit it, or put it back with git checkout -- ${path}`,
    );
  }
  return { sha256: hashOf(committed.content), content: committed.content };
}

/**
 * For a step whose every attempt writes its artifact anew: the artifact the working tree holds
 * when it is not the one the item branch holds (an interrupted or refused attempt's, or anything
 * put there), for the next attempt's check; null when there is none.
 */
function leftBehind(
  repoDir: string,
  itemDir: string,
  step: StepDefinition,
  before: readonly ChangedPath[],
): Buffer | null {
  const path = `${itemDir}/${step.artifact}`;
  return before.some((change) => change.path === path)
    ? readArtifact(repoDir, path, null).content
    : null;
}

/**
 * Removes the artifact of a step whose every attempt writes it anew, committed or not, without
 * following a link, and says so on stderr when something stood there; returns the changes from
 * the start commit as they are then. The agent writes the file into an empty place, so an agent
 * that writes nothing leaves no artifact, and nothing that stood there becomes its result.
 */
function clearArtifact(
  repoDir: string,
  branch: ItemBranch,
  itemDir: string,
  step: StepDefinition,
  env: Env,
  io: StepIo,
): ChangedPath[] {
  const path = `${itemDir}/${step.artifact}`;
  let stood = true;
  try {
    lstatSync(join(repoDir, path));
  } catch {
    stood = false;
  }
  if (stood) {
    removePath(repoDir, Buffer.from(path));
    io.stderr(
      `winch step: winch removed ${path} before the agent started: each attempt writes it anew\n`,
    );
  }
  return listChanges(repoDir, branch.start, env, notAgents(itemDir));
}

/**
 * For a step whose agent reads the round before's artifact where it stands: the artifact as the
 * start commit holds it, written over whatever else stood at its path (an uncommitted approve, an
 * interrupted or refused attempt's file), or no file when the commit holds none. Says on stderr
 * what it replaced; returns the changes from the start commit as they are then.
 */
function committedInPlace(
  p: Prepared,
  step: StepDefinition,
  env: Env,
  io: StepIo,
): ChangedPath[] {
  const path = `${p.itemDir}/${step.artifact}`;
  const committed = fileAt(p.repoDir, p.branch.start, path, env);
  const here = p.before.some((change) => change.path === path);
  if (here) {
    removePath(p.repoDir, Buffer.from(path));
    io.stderr(
      `winch step: winch removed ${path} before the agent started, which ${p.branch.branch} does not hold at ${p.branch.start}${committed.kind === "file" ? `, and wrote the one it holds there: the agent reads the round before's ${step.artifact} there and writes this round's` : ": each attempt writes it anew"}\n`,
    );
    if (committed.kind === "file") {
      writeOwnFile(p.repoDir, path, committed.content);
    }
  }
  return listChanges(p.repoDir, p.branch.start, env, notAgents(p.itemDir));
}

/**
 * After an attempt of a step whose artifact winch removed at the start: when the attempt left no
 * artifact, the one the start commit holds is written back, so the working tree is at that
 * commit again. Anything the attempt left there is left alone.
 */
function restoreCleared(
  p: Prepared,
  step: StepDefinition,
  env: Env,
  io: StepIo,
): void {
  const path = `${p.itemDir}/${step.artifact}`;
  try {
    lstatSync(join(p.repoDir, path));
    return;
  } catch {}
  try {
    const committed = fileAt(p.repoDir, p.branch.start, path, env);
    if (committed.kind === "file") {
      writeOwnFile(p.repoDir, path, committed.content);
    }
  } catch (error) {
    io.stderr(
      `winch step: ${path} as ${p.branch.start} holds it could not be written back: ${(error as Error).message}\n`,
    );
  }
}

/**
 * Whether the file at `path` is one the attempt left anew: it stands, and it is not the regular
 * file that stood there before as `fingerprint` sees it.
 */
function leftNew(
  path: string,
  before: Before | null,
  fingerprint: (content: Buffer) => string,
): boolean {
  try {
    lstatSync(path);
  } catch {
    return false;
  }
  const now = snapshot(path, fingerprint, null);
  return (
    before === null || now === null || now.fingerprint !== before.fingerprint
  );
}

/**
 * Puts the file at `path` back as the start commit holds it, or removes it when the commit holds
 * none: what an attempt that asked for runs left as its review is no verdict, and neither a
 * person nor the job that publishes verdicts may take it for one.
 */
function putCommittedBack(
  p: Prepared,
  path: string,
  env: Env,
  io: StepIo,
): void {
  try {
    const committed = fileAt(p.repoDir, p.branch.start, path, env);
    if (committed.kind === "file")
      writeOwnFile(p.repoDir, path, committed.content);
    else removePath(p.repoDir, Buffer.from(path));
  } catch (error) {
    io.stderr(
      `winch step: ${path} could not be put back as ${p.branch.start} holds it: ${(error as Error).message}\n`,
    );
  }
}

/**
 * `review-check.txt` for a step whose artifact winch checks: the check of what the last attempt
 * left in the item folder, when it failed. Nothing the agent wrote stands as winch's verdict:
 * winch runs its own check on the file.
 */
function checkHandOver(
  step: StepDefinition,
  left: Buffer | null,
  committed: string | null,
  round: number | null,
): () => HandedFiles {
  return () => {
    if (left === null || step.check === undefined || !isUtf8(left)) return {};
    // A file an interrupted or out-of-bounds attempt left is the agent's, without winch's block:
    // the check is given this attempt's round, as the check after the attempt sees it, so the
    // findings of the round before are counted as carried, not as new. The text stays as the
    // agent finds it, so the lines the sentences name are its lines.
    const problems = step.check(left.toString("utf8"), committed, round);
    return problems.length === 0
      ? {}
      : {
          "review-check.txt": Buffer.from(
            reviewCheckText(step.artifact, problems),
          ),
        };
  };
}

/**
 * winch's own files are not the agent's to change: winch writes them again from what it holds,
 * so they are left out of the agent's change, and so is the metrics journal, which winch keeps
 * out of git.
 */
function notAgents(itemDir: string): (path: string) => boolean {
  const own = new Set(ownPaths(itemDir));
  const journalDir = `${DEFAULT_JOURNAL.split("/")[0]}/`;
  return (path) => own.has(path) || path.startsWith(journalDir);
}

/**
 * Puts the phase into the record as the one under way, unless it is there already; refuses a
 * phase that is done, or one that would leave a gap after the phases the record holds.
 */
function phaseUnderWay(record: ExecutionRecord, phase: number): void {
  const entry = record.phases.find((p) => p.phase === phase);
  if (entry?.commit != null) {
    throw new StepError(
      `phase ${phase} of item ${record.item} is done: the record names its commit ${entry.commit}`,
    );
  }
  if (entry !== undefined) return;
  const last = record.phases[record.phases.length - 1];
  if (last !== undefined && last.commit === null) {
    throw new StepError(
      `phase ${phase} cannot start: phase ${last.phase} of item ${record.item} is still under way`,
    );
  }
  if (record.phases.length !== phase - 1) {
    throw new StepError(
      `phase ${phase} cannot start: the record of item ${record.item} holds ${record.phases.length} ${record.phases.length === 1 ? "phase" : "phases"}`,
    );
  }
  record.phases.push({
    phase,
    commit: null,
    fixAttempts: 0,
    humanCheck: null,
  });
}

/**
 * The item on its branch, with the record winch goes on from: what `winch run` reads between
 * attempts to tell where the run is, and what its stop commits.
 */
export interface ItemSession {
  repoDir: string;
  env: Env;
  loaded: LoadedSetup;
  tracker: Tracker;
  host: CodeHost;
  item: Item;
  branch: ItemBranch;
  /** Relative to the repository root, with `/` separators. */
  itemDir: string;
  /** The record winch holds; `commitItem` writes and commits it as it is then. */
  record: ExecutionRecord;
  /** The commit the item branch is at now. */
  tip: string;
  trace: RecordTrace;
  /**
   * Whether the working tree is on the item branch. An item that is not taken is opened without
   * moving it: the branch, the folder and the record are where they would be, and the record is
   * empty, until the take enters it (`enterItem`).
   */
  entered: boolean;
  /** The clock the take dates its resources by. */
  now: () => Date;
  /** Where this machine keeps the clone and the home directory, for the check (#95). */
  paths: MachinePaths;
  /** The replacement of those paths, for every text of the item winch publishes. */
  relative: Relative;
}

/**
 * Opens the item as a step does before its attempt, up to the record: the setup from the remote,
 * the tracker and the item (refused when it is closed), the item branch, winch's own paths and
 * the record, which it writes back into the working tree (a record winch set aside to move the
 * tree would be lost otherwise). An item that is not taken is
 * opened without entering its branch, so that the take decides first whether anything is made
 * for it. Writes nothing else and starts no agent.
 */
export async function openItem(
  ref: string,
  context: StepContext,
  io: StepIo,
  prefix = "winch run",
): Promise<ItemSession> {
  const { env } = context;
  const repoDir = repositoryRoot(context.cwd, env);
  const loaded = loadSetupFromRemote(repoDir, { env });
  const tracker = (context.tracker ?? defaultTracker(context))(loaded, repoDir);
  const host = (context.host ?? defaultHost(context))(loaded, repoDir);
  const item = await tracker.read(ref);
  if (item.closed) throw new StepError(`item ${item.ref} is closed`);
  const session = itemSession(
    repoDir,
    env,
    loaded,
    tracker,
    host,
    item,
    context,
  );
  if (isTaken(session)) {
    // A take left in this clone goes to origin first, before the working tree moves.
    await sendTake(session, io, prefix);
    enterItem(session, io);
  }
  return session;
}

/**
 * The item of a session that was entered, as this clone holds it now: the branch's commit, what was
 * last pushed of it, and the record. Asks neither the tracker nor origin, so it also answers once
 * the token of both has ended (#94).
 */
export function sameItem(last: ItemSession, io: StepIo): ItemSession {
  const { repoDir, env, item, itemDir, trace } = last;
  const { branch: name } = last.branch;
  const tip = gitOrFail(
    repoDir,
    ["rev-parse", "--verify", `refs/heads/${name}`],
    `cannot resolve ${name}`,
    env,
  );
  const branch: ItemBranch = {
    ...last.branch,
    start: tip,
    // `pushBranch()` moves this ref with each push that reached origin.
    remoteTip:
      gitQuiet(
        repoDir,
        ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`],
        env,
      ) || null,
    setAside: null,
  };
  const record = readRecord(repoDir, branch, itemDir, item, trace, env, io);
  return { ...last, branch, tip, record };
}

/** What the check before a push needs to know of the item. */
function pushCheck(at: {
  itemDir: string;
  paths: MachinePaths;
  loaded: LoadedSetup;
  branch: FoundBranch;
}): PushCheck {
  const { itemDir, paths, loaded, branch } = at;
  // A commit pushed since is looked at once more: it passed, so it passes again.
  return {
    itemDir,
    paths,
    onOrigin: [
      loaded.commit,
      ...(branch.remoteTip === null ? [] : [branch.remoteTip]),
    ],
  };
}

/**
 * The item with its branch found but not entered, and an empty record. Refuses a branch whose
 * commits that are not on origin name a path of this machine in the item's files (#95): the next
 * push would be refused for it, after an agent was paid for.
 */
function itemSession(
  repoDir: string,
  env: Env,
  loaded: LoadedSetup,
  tracker: Tracker,
  host: CodeHost,
  item: Item,
  context: StepContext,
): ItemSession {
  const found = findItemBranch(repoDir, item, loaded.commit, env);
  const paths = machinePaths(repoDir, context.cwd, env);
  const replace = context.replacePaths ?? replaceMachinePaths;
  if (found.start !== found.remoteTip && found.start !== loaded.commit) {
    const places = machinePathsToPush(
      repoDir,
      found.start,
      pushCheck({ itemDir: found.folder, paths, loaded, branch: found }),
      env,
    );
    if (places.length > 0) {
      throw new StepError(
        `${found.branch} has commits in this clone that origin does not hold and winch would not push: ${machinePathText(places)}. Nothing was started and nothing was pushed, because a push would keep a path of this machine in the repository's history. First git switch ${found.branch}, since this clone may be on another branch. Then take the path out of a commit of yours (git commit --amend for the last one), or drop ${found.remoteTip === null ? `every commit of the branch, which origin does not have (git reset --hard ${loaded.ref}; the next run takes the item again)` : `these commits (git reset --hard origin/${found.branch})`}. The next run goes on from what is left and does the rest again`,
      );
    }
  }
  return {
    repoDir,
    env,
    loaded,
    tracker,
    host,
    item,
    branch: { ...found, setAside: null },
    itemDir: found.folder,
    record: emptyRecord(item.ref),
    tip: found.start,
    trace: recordTrace(repoDir, item, env),
    entered: false,
    now: context.now ?? (() => new Date()),
    paths,
    relative: (text) => replace(text, paths),
  };
}

/**
 * Whether the item is taken: the commit its branch is at holds `requirements.md`, and the
 * default branch does not hold that commit. A folder that came onto the default branch with a
 * merged pull request is an earlier take of an item that has no branch now (a reopened item),
 * so the item is taken anew. What stands at the path and is not a regular file is an error,
 * never a reason to take the item again.
 */
export function isTaken(session: ItemSession): boolean {
  const path = `${session.itemDir}/${REQUIREMENTS_FILE}`;
  const entry = fileAt(session.repoDir, session.tip, path, session.env);
  if (entry.kind === "other") {
    throw new StepError(
      `${path} on ${session.branch.branch} cannot be read: ${entry.what}`,
    );
  }
  return entry.kind === "file" && !onDefaultBranch(session, session.tip);
}

/**
 * Whether origin's item branch holds the take, as `isTaken` tells it of the commit there; false
 * when origin has no branch for the item.
 */
export function takeOnOrigin(session: ItemSession): boolean {
  const remote = session.branch.remoteTip;
  if (remote === null) return false;
  const path = `${session.itemDir}/${REQUIREMENTS_FILE}`;
  return (
    fileAt(session.repoDir, remote, path, session.env).kind === "file" &&
    !onDefaultBranch(session, remote)
  );
}

function onDefaultBranch(session: ItemSession, commit: string): boolean {
  return isAncestor(
    session.repoDir,
    commit,
    session.loaded.commit,
    session.env,
  );
}

/**
 * Puts the working tree on the item branch, checks winch's own paths, reads the record winch
 * goes on from and writes it back into the working tree with its trace.
 */
export function enterItem(session: ItemSession, io: StepIo): void {
  const { repoDir, item, env } = session;
  const branch = enterItemBranch(repoDir, item, session.loaded.commit, env, {
    own: [REQUIREMENTS_FILE, RECORD_FILE],
  });
  const itemDir = branch.folder;
  for (const path of [...ownPaths(itemDir), DEFAULT_JOURNAL]) {
    const unsafe = ownPathProblem(repoDir, path);
    if (unsafe !== null) {
      throw new StepError(`winch does not write ${path}: ${unsafe}`);
    }
  }
  const record = readRecord(
    repoDir,
    branch,
    itemDir,
    item,
    session.trace,
    env,
    io,
  );
  const untraced = writeRecord(
    repoDir,
    session.trace,
    `${itemDir}/${RECORD_FILE}`,
    serializeRecord(record),
    env,
  );
  if (untraced !== null) throw new StepError(untraced);
  session.branch = branch;
  session.itemDir = itemDir;
  session.record = record;
  session.tip = branch.start;
  session.entered = true;
}

/**
 * Commits the files and the session's record on the item branch, the record also written into
 * the working tree first, as a step's publishing does. A record that cannot be written there is
 * said on stderr and still committed from memory. Throws when the commit fails.
 */
export function commitItem(
  session: ItemSession,
  files: readonly FileToCommit[],
  message: string,
  io: StepIo,
  prefix: string,
): void {
  const path = `${session.itemDir}/${RECORD_FILE}`;
  const text = serializeRecord(session.record);
  try {
    const untraced = writeRecord(
      session.repoDir,
      session.trace,
      path,
      text,
      session.env,
      { repair: true },
    );
    if (untraced !== null) io.stderr(`${prefix}: ${untraced}\n`);
  } catch (error) {
    io.stderr(
      `${prefix}: winch could not write ${path} in the working tree: ${(error as Error).message}; the commit holds it\n`,
    );
  }
  session.tip = commitFiles(
    session.repoDir,
    session.branch.branch,
    session.tip,
    [...files, { path, content: text }],
    message,
    session.env,
  );
}

/**
 * Writes the session's record into the working tree with its trace, and commits nothing: what the
 * run counts between two attempts of one station. Throws when the record cannot be written.
 */
export function keepItemRecord(
  session: ItemSession,
  io: StepIo,
  prefix: string,
): void {
  const untraced = writeRecord(
    session.repoDir,
    session.trace,
    `${session.itemDir}/${RECORD_FILE}`,
    serializeRecord(session.record),
    session.env,
    { repair: true },
  );
  if (untraced !== null) io.stderr(`${prefix}: ${untraced}\n`);
}

/** Pushes the item branch unless origin already holds its tip. Throws when the push fails. */
export function pushItem(session: ItemSession): void {
  if (session.tip === session.branch.remoteTip) return;
  pushBranch(
    session.repoDir,
    session.branch.branch,
    session.tip,
    pushCheck(session),
    session.env,
  );
  session.branch.remoteTip = session.tip;
}

/**
 * After a move, writes back the plan winch set aside, when the branch's own plan is the same at
 * the commit the working tree left and at the commit it moved to; otherwise the branch's plan,
 * which another clone or a person committed since, wins, and stderr says that the plan left in
 * the working tree was dropped. Only the plan of this item's folder is carried; a plan set aside
 * from another folder of the item goes back where it was.
 */
function putPlanBack(
  repoDir: string,
  branch: ItemBranch,
  artifact: string,
  env: Env,
  io: StepIo,
): void {
  const aside = branch.setAside;
  if (aside === null) return;
  const path = `${branch.folder}/${artifact}`;
  for (const other of aside.files) {
    if (other.path === path || !other.path.endsWith(`/${artifact}`)) continue;
    try {
      writeOwnFile(repoDir, other.path, other.content);
      io.stderr(
        `winch step: ${other.path} is not the ${artifact} of ${path}; it was left where it was\n`,
      );
    } catch (error) {
      io.stderr(
        `winch step: ${other.path} could not be written back after the move: ${(error as Error).message}\n`,
      );
    }
  }
  const kept = aside.files.find((file) => file.path === path);
  if (kept === undefined) return;
  const blob = (commit: string | null) =>
    commit === null
      ? null
      : gitQuiet(
          repoDir,
          ["rev-parse", "--verify", "--quiet", `${commit}:${kept.path}`],
          env,
        );
  if (blob(aside.from) !== blob(branch.start)) {
    io.stderr(
      `winch step: the ${artifact} left in the working tree was not carried onto ${branch.branch}: the branch's ${kept.path} changed since\n`,
    );
    return;
  }
  try {
    writeOwnFile(repoDir, kept.path, kept.content);
  } catch (error) {
    io.stderr(
      `winch step: the ${artifact} left in the working tree could not be written back after the move: ${(error as Error).message}\n`,
    );
  }
}

/**
 * On CI nobody is at the keyboard, so the person who set the item's run signal must be listed in
 * the setup from the default branch. A refusal is told on stderr and in an event comment; a
 * comment that cannot be written leaves the refusal as it is.
 */
async function refuseUnlessAllowed(
  stepName: string,
  item: Item,
  tracker: Tracker,
  loaded: LoadedSetup,
  io: StepIo,
): Promise<void> {
  const refusal = await startRefusal(tracker, item, loaded);
  if (refusal === null) return;
  const said = `refused to start ${stepName} for item ${item.ref} on CI: ${refusal.reason}`;
  io.stderr(`winch step: ${said}\n`);
  try {
    await tracker.postEvent(item.ref, refusalEvent(stepName, refusal, loaded));
  } catch (error) {
    io.stderr(
      `winch step: the refusal was not posted on item ${item.ref}: ${(error as Error).message}\n`,
    );
  }
  throw new Refused(said);
}

/**
 * The budget needs the record, which is known only once the item branch is entered; it comes
 * before winch's other writes and the journal, so a refused step is no attempt. The stop goes
 * into the working tree's record only: nothing is committed, pushed or posted for it.
 */
function refuseOverBudget(
  stepName: string,
  round: number | null,
  record: ExecutionRecord,
  loaded: LoadedSetup,
  repoDir: string,
  itemDir: string,
  trace: RecordTrace,
  env: Env,
): void {
  const refusal = budgetRefusal(record.counters, loaded.setup.limits);
  if (refusal === null) return;
  const path = `${itemDir}/${RECORD_FILE}`;
  const stopped = { reason: BUDGET_STOP, step: stepName, round };
  let unwritten = "";
  try {
    const untraced = writeRecord(
      repoDir,
      trace,
      path,
      serializeRecord({ ...record, stopped }),
      env,
    );
    if (untraced !== null) unwritten = `\nwinch step: ${untraced}`;
  } catch (error) {
    unwritten = `\nwinch step: the stop could not be written into ${path}: ${(error as Error).message}`;
  }
  throw new OverBudget(
    `refused to start ${stepName} for item ${record.item}: ${refusal}${unwritten}`,
    refusal,
  );
}

/**
 * Adds round `round` to the loop's rounds, unless the record holds it already: a review that is
 * started again after an interruption or a failed attempt is the same round, not a new one.
 */
function openRound(
  record: ExecutionRecord,
  loop: ReviewLoop,
  round: number,
): void {
  const rounds = record.rounds[loop];
  if (rounds.length === round) return;
  if (rounds.length !== round - 1) {
    throw new StepError(
      `round ${round} cannot start: the record holds ${rounds.length} rounds of the ${loop === "planReview" ? "plan review" : "code review"} loop`,
    );
  }
  rounds.push({ round, fixAttempts: 0 });
}

/**
 * Writes the skill into a new temporary directory, outside the repository, that the agent may
 * read. `dirs` owns the directory from the moment it exists, so a copy that cannot be completed
 * is removed with the rest.
 */
export function skillCopy(
  dirs: TemporaryDirs,
  skill: string,
  text: string,
): { skillDir: string; skillFile: string } {
  const skillDir = dirs.make("winch-skill-");
  const skillFile = join(skillDir, skill, "SKILL.md");
  mkdirSync(join(skillDir, skill));
  writeFileSync(skillFile, text);
  return { skillDir, skillFile };
}

/** The paths of winch's own files for an item folder, the journal's aside. */
function ownPaths(itemDir: string): string[] {
  return [
    `${itemDir}/${REQUIREMENTS_FILE}`,
    `${itemDir}/${RECORD_FILE}`,
    JOURNAL_IGNORE,
  ];
}

/**
 * The record this run goes on from. The working tree's record is taken only as the one winch
 * wrote last, which the trace names: it may hold what a commit that failed could not keep (or
 * the stop of a refused step). It is taken when winch did not have to move the working tree,
 * and the branch's record when there is none. After a move, the record winch set aside is taken
 * when the branch's record did not change across the move (a new start on a default branch that
 * moved on); otherwise the branch's record, which another clone wrote since, wins. Both are
 * compared as read, in version 2, so an upgrade is no change. Without a trace (a clone this
 * winch has not written a record in), the working tree's record is taken as before #20.
 */
function readRecord(
  repoDir: string,
  branch: ItemBranch,
  itemDir: string,
  item: Item,
  trace: RecordTrace,
  env: Env,
  io: StepIo,
): ExecutionRecord {
  const path = `${itemDir}/${RECORD_FILE}`;
  const last = readTrace(trace);
  const aside = branch.setAside;
  if (aside === null) {
    const content = readOwnFile(repoDir, path);
    const here = content === null ? null : blobId(repoDir, content, env);
    const onBranch = () =>
      recordAt(repoDir, branch.start, path, branch.branch, item, env);
    if (last === null || (here !== null && here === last)) {
      if (content === null) return onBranch();
      return checkedRecord(content.toString("utf8"), path, item);
    }
    // Maybe a newer winch's record: refused as on every other way, never dropped.
    if (content !== null) refuseUnreadable(content, path, item);
    const held = blobAt(repoDir, branch.start, path, branch.branch, env);
    if (held !== null && held === last) {
      io.stderr(
        `${notLast(path)}; ${branch.branch} holds that one, and winch goes on from it\n`,
      );
      return onBranch();
    }
    // A person who chose the branch's record (the way out of the refusal below).
    if (here === held) {
      io.stderr(
        here === null
          ? `winch step: the working tree holds no execution record ${path}, though winch wrote one last; nor does ${branch.branch}, and winch starts a new record\n`
          : `${notLast(path)}; it is the one ${branch.branch} holds, and winch goes on from it\n`,
      );
      return onBranch();
    }
    throw new StepError(notLastRefusal(path, branch.branch, held !== null));
  }
  const onBranch = recordAt(
    repoDir,
    branch.start,
    path,
    branch.branch,
    item,
    env,
  );
  const kept = aside.files.find((file) =>
    file.path.endsWith(`/${RECORD_FILE}`),
  );
  if (kept === undefined) return onBranch;
  let written: ExecutionRecord | null = null;
  try {
    written = checkedRecord(kept.content.toString("utf8"), kept.path, item);
  } catch (error) {
    // Maybe a newer winch's record: it goes back where it was, so the next run finds it and
    // refuses it the same way instead of losing what it counted.
    if (error instanceof UnreadableVersion) putBack(repoDir, kept, error);
    if (!(error instanceof StepError)) throw error;
  }
  const keptId = blobId(repoDir, kept.content, env);
  if (last !== null && keptId !== last) {
    const before =
      aside.from === null
        ? null
        : blobAt(repoDir, aside.from, kept.path, "the commit before", env);
    const atStart = blobAt(
      repoDir,
      branch.start,
      kept.path,
      branch.branch,
      env,
    );
    if (last === before || last === atStart) {
      io.stderr(
        `${notLast(kept.path)}; a commit holds that one, and winch goes on from the record ${branch.branch} holds\n`,
      );
      return onBranch;
    }
    // The same rule as without a move, where this record would be the branch's.
    if (keptId === atStart) {
      io.stderr(
        `${notLast(kept.path)}; it is the one ${branch.branch} holds, and winch goes on from it\n`,
      );
      return onBranch;
    }
    // Put back, so the next run refuses it again instead of going on without what it lost.
    putBack(
      repoDir,
      kept,
      new StepError(notLastRefusal(kept.path, branch.branch, atStart !== null)),
    );
  }
  // Not a record winch wrote for this item: the branch's record is all there is.
  if (written === null) return onBranch;
  const before =
    aside.from === null
      ? emptyRecord(item.ref)
      : recordAt(
          repoDir,
          aside.from,
          kept.path,
          "the commit before",
          item,
          env,
        );
  return serializeRecord(before) === serializeRecord(onBranch)
    ? written
    : onBranch;
}

function notLast(path: string): string {
  return `winch step: the execution record ${path} in the working tree is not the one winch wrote last`;
}

/** The refusal, with the two ways out of it: the branch's record, or one a person commits. */
function notLastRefusal(path: string, branch: string, held: boolean): string {
  const fromBranch = held
    ? `run \`git checkout HEAD -- ${path}\``
    : `remove ${path}, as ${branch} holds none`;
  return `the execution record ${path} is not the one winch wrote last in this working tree, and ${branch} does not hold that one either: what winch counted only in this working tree is lost with it. To go on from the record ${branch} holds, ${fromBranch}; to go on from a record you trust, commit it on ${branch}`;
}

/** Throws when `content` is a record of a version this winch does not read. */
function refuseUnreadable(content: Buffer, path: string, item: Item): void {
  try {
    checkedRecord(content.toString("utf8"), path, item);
  } catch (error) {
    if (!(error instanceof StepError) || error instanceof UnreadableVersion) {
      throw error;
    }
  }
}

function putBack(repoDir: string, file: SetAsideFile, error: Error): never {
  try {
    writeOwnFile(repoDir, file.path, file.content);
  } catch (failure) {
    throw new StepError(
      `${error.message}\nwinch step: the record winch set aside could not be put back at ${file.path}: ${(failure as Error).message}`,
    );
  }
  throw error;
}

/** The record in the tree of `commit`, or an empty one when it holds none. */
function recordAt(
  repoDir: string,
  commit: string,
  path: string,
  where: string,
  item: Item,
  env: Env,
): ExecutionRecord {
  const id = blobAt(repoDir, commit, path, where, env);
  if (id === null) return emptyRecord(item.ref);
  const text = gitOrFail(
    repoDir,
    ["cat-file", "blob", id],
    `cannot read ${path} on ${where}`,
    env,
  );
  return checkedRecord(text, path, item);
}

/** The blob id of the record in the tree of `commit`, or null when it holds none. */
function blobAt(
  repoDir: string,
  commit: string,
  path: string,
  where: string,
  env: Env,
): string | null {
  const entry = gitOrFail(
    repoDir,
    ["ls-tree", "-z", commit, "--", path],
    `cannot look for ${path} on ${where}`,
    env,
  );
  if (entry === "") return null;
  const id = /^100644 blob ([0-9a-f]+)\t/.exec(entry)?.[1];
  if (id === undefined) {
    throw new StepError(
      `the execution record ${path} on ${where} is not a regular file`,
    );
  }
  return id;
}

/** The id git gives `content` as a blob, so a file compares with a tree entry exactly. */
function blobId(repoDir: string, content: string | Buffer, env: Env): string {
  return gitOrFail(
    repoDir,
    ["hash-object", "--no-filters", "--stdin"],
    "cannot hash the execution record",
    env,
    content,
  );
}

function recordTrace(repoDir: string, item: Item, env: Env): RecordTrace {
  const root = gitOrFail(
    repoDir,
    ["rev-parse", "--absolute-git-dir"],
    "cannot find the git directory",
    env,
  );
  const path = `winch/records/${safeRef(item.ref)}`;
  const inside = relative(repoDir, join(root, path));
  return {
    root,
    path,
    shown: inside.startsWith("..") ? join(root, path) : inside,
  };
}

/**
 * The blob id the trace names; null when there is no trace, and "" when what stands there is
 * not a trace winch wrote, which names no record.
 */
function readTrace(trace: RecordTrace): string | null {
  if (ownPathProblem(trace.root, trace.path) !== null) return "";
  let content: Buffer | null;
  try {
    content = readOwnFile(trace.root, trace.path);
  } catch {
    return "";
  }
  if (content === null) return null;
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(content.toString("latin1"))
    ? content.toString("latin1").trimEnd()
    : "";
}

/**
 * Writes the trace of `content`, then `content` as the working tree's record. The record is
 * written also when the trace is not: the older trace names another record, so the next run
 * does not take this one as winch's. Throws when the record could not be written; returns
 * why the trace could not be, or null.
 */
function writeRecord(
  repoDir: string,
  trace: RecordTrace,
  path: string,
  content: string,
  env: Env,
  options: { repair?: boolean } = {},
): string | null {
  let unwritten: string | null = null;
  try {
    writeOwnFile(trace.root, trace.path, `${blobId(repoDir, content, env)}\n`, {
      repair: true,
    });
  } catch (error) {
    unwritten = `winch could not write ${trace.shown}, its trace of the execution record: ${(error as Error).message}`;
  }
  try {
    writeOwnFile(repoDir, path, content, options);
  } catch (error) {
    const also = unwritten === null ? "" : `; ${unwritten}`;
    throw new OwnFileError(`${(error as Error).message}${also}`);
  }
  return unwritten;
}

function checkedRecord(
  text: string,
  path: string,
  item: Item,
): ExecutionRecord {
  let record: ExecutionRecord;
  try {
    record = parseRecord(text);
  } catch (error) {
    if (!(error instanceof RecordError)) throw error;
    const Refusal =
      error instanceof RecordVersionError ? UnreadableVersion : StepError;
    throw new Refusal(
      `the execution record ${path} cannot be used: ${error.message}`,
    );
  }
  if (record.item !== item.ref) {
    throw new StepError(
      `the execution record ${path} belongs to item ${record.item}, not ${item.ref}`,
    );
  }
  return record;
}

async function attempt(
  stepName: string,
  defined: StepDefinition,
  p: Prepared,
  io: StepIo,
  context: StepContext,
  stop: Stop,
): Promise<StepOutcome> {
  if (stop.signal !== null)
    return { kind: "interrupted", code: stop.report(io) };
  const { env } = context;
  const journal = defaultJournalPath(p.repoDir);
  const attemptId = randomUUID();
  // An attempt whose agent asks for runs becomes the request's attempt (#75): from then on its
  // step, artifact, snapshot and committed text are the request's.
  let step = defined;
  let artifact = `${p.itemDir}/${step.artifact}`;
  // As the attempt's artifact is compared once its paths are replaced: one that differs from
  // what stood there only in how it writes a path is not fresh.
  const fingerprintFor = (of: StepDefinition) => {
    const agents = fingerprintOf(of);
    return (content: Buffer) => agents(relativeBytes(content, p.relative));
  };
  let fingerprint = fingerprintFor(step);
  let before = snapshot(
    join(p.repoDir, artifact),
    fingerprint,
    vouched(p, stepName, step),
  );
  let committedArtifact = p.committedArtifact;
  const request =
    p.asks === null
      ? null
      : {
          path: `${p.itemDir}/${REQUEST_FILE}`,
          fingerprint: fingerprintFor(p.asks.step),
          before: snapshot(
            join(p.repoDir, p.itemDir, REQUEST_FILE),
            fingerprintFor(p.asks.step),
            null,
          ),
        };
  let asked = false;
  const { profile } = p.resolved;
  io.stdout(
    [
      `Step: ${stepName} for item ${p.item.ref}`,
      `Setup: ${SETUP_PATH} from ${p.loaded.ref} at ${p.loaded.commit}`,
      `Profile: ${p.resolved.name} (provider ${profile.provider}, model ${profile.model}${profile.effort === null ? "" : `, effort ${profile.effort}`})`,
      `Branch: ${p.branch.branch}`,
      `Item folder: ${p.itemDir}`,
      `Attempt: ${attemptId}`,
      "",
    ].join("\n"),
  );

  // winch appends only to a journal file it created itself, never into one with another link.
  writeOwnFile(
    p.repoDir,
    DEFAULT_JOURNAL,
    readOwnFile(p.repoDir, DEFAULT_JOURNAL) ?? Buffer.alloc(0),
  );
  recordStart(journal, {
    attemptId,
    item: p.item.ref,
    step: stepName,
    phase: p.phase === null ? null : String(p.phase),
    commit: p.branch.start,
    skillVersion: p.skillVersion,
    setupVersion: p.loaded.commit,
    profile: p.resolved.name,
    model: profile.model,
    effort: profile.effort,
    place: p.place,
    round: p.round,
  });
  // What winch holds for its own files while the agent runs; the journal as it is now, which
  // is what it held before plus this start.
  const own = (path: string, content: Buffer): OwnFile => ({
    root: p.repoDir,
    path,
    shown: path,
    content,
  });
  const held: OwnFile[] = [
    own(`${p.itemDir}/${REQUIREMENTS_FILE}`, p.requirements),
    // Before the record, as writeRecord() does.
    {
      root: p.trace.root,
      path: p.trace.path,
      shown: p.trace.shown,
      content: Buffer.from(`${p.recordId}\n`),
    },
    own(`${p.itemDir}/${RECORD_FILE}`, Buffer.from(serializeRecord(p.record))),
    own(JOURNAL_IGNORE, Buffer.from("*\n")),
    own(
      DEFAULT_JOURNAL,
      readOwnFile(p.repoDir, DEFAULT_JOURNAL) ?? Buffer.alloc(0),
    ),
  ];

  const journalAt: JournalAt = {
    repoDir: p.repoDir,
    item: p.item.ref,
    setup: p.loaded.setup,
    place: p.place,
    env,
  };
  // Before the agent, so that an attempt whose job dies shows as one without an end.
  await collectRecords(journalAt, io.stderr, "winch step");

  // What stood in the working tree before the agent, for a step that puts back what its
  // attempt changes outside its boundary: a person's uncommitted file goes back to the person's
  // version, not to the commit's (attemptStep() keeps it, or starts no agent).
  const beforeTree = p.beforeTree;

  let result: LaunchResult | null = null;
  let verdict: Verdict;
  try {
    // On CI the reviewer runs nothing: no code of the change runs in its job (#67).
    const tools = attemptTools(
      p.hostChecks ? withoutShell(p.rules) : p.rules,
      p.loaded.setup.checks,
      (command) => p.launcher.commandRefusal(command),
    );
    for (const withheld of tools.withheld) {
      io.stderr(`winch step: ${withheldCheckLine(p.rules, withheld)}\n`);
    }
    const told: AttemptPrompt = {
      stepName,
      step,
      itemRef: p.item.ref,
      repoDir: p.repoDir,
      itemDir: p.itemDir,
      skillFile: p.skillFile,
      inputDir: p.inputDir,
      inputLines: p.inputLines,
      phase: p.phase,
      round: p.round,
      commands: tools.commands,
      withheld: tools.withheld.map(({ command }) => command),
      checksAfter: p.rules.checks,
      backFrom: p.backFrom,
      hostChecks: p.hostChecks,
      ...(p.asks === null ? {} : { asks: p.asks.used ? "used" : "open" }),
    };
    result = await p.launcher.launch({
      cwd: p.repoDir,
      prompt: stepPrompt(told),
      profile,
      tools: tools.tools,
      commands: tools.commands,
      readDirs: [p.skillDir, p.inputDir],
      vars: agentVars(told),
      env,
      abort: stop.controller.signal,
    });
    // No end record: the journal shows the attempt as interrupted. Nothing is published.
    if (result.interrupted) {
      restoreBranch(p, io, env);
      restoreOwnFiles(held, io);
      if (p.rules.code) {
        const taken = takeChange(p, env);
        abandon(p, io, env, {
          tree: "change" in taken ? agentTree(p, taken.change, io, env) : null,
          why: "it was interrupted",
          outside: "change" in taken ? taken.outside : [],
          checks: null,
        });
      } else if (step.undoOutside) {
        const taken = takeChange(p, env);
        if ("change" in taken) {
          undoOutside(p, taken.change, taken.outside, beforeTree, io, env);
        }
      }
      io.stdout("Outcome: interrupted\n");
      return { kind: "interrupted", code: stop.report(io) };
    }
    verdict = judge(result, p.repoDir, artifact, before, fingerprint);
    // An agent that ended well and left a new request asked for runs: the request is the
    // attempt's result, whatever review.md it left, which goes back to the committed one.
    if (
      request !== null &&
      p.asks !== null &&
      !["launch-failed", "agent-exit", "agent-error"].includes(
        verdict.cause ?? "",
      ) &&
      leftNew(
        join(p.repoDir, request.path),
        request.before,
        request.fingerprint,
      )
    ) {
      asked = true;
      putCommittedBack(p, artifact, env, io);
      step = p.asks.step;
      artifact = request.path;
      fingerprint = request.fingerprint;
      before = request.before;
      committedArtifact =
        p.asks.committed === null ? null : p.relative(p.asks.committed);
      verdict = readArtifact(p.repoDir, artifact, before, fingerprint).verdict;
    }
  } catch (error) {
    verdict = failure("internal-error", (error as Error).message);
  }
  const branchBack = restoreBranch(p, io, env);
  const unwritten = restoreOwnFiles(held, io);
  if (verdict.cause === null && (!branchBack || unwritten.length > 0)) {
    verdict = failure(
      "internal-error",
      branchBack
        ? `winch could not write its own files again: ${unwritten.join(", ")}`
        : `winch could not put ${p.branch.branch} back where it started`,
    );
  }
  let journalWritten = !unwritten.includes(DEFAULT_JOURNAL);

  // The boundary, on what the agent left, before winch stamps anything into a step's file. An
  // attempt that already failed keeps its cause, unless the run attempts that cause again (a
  // fix's review.md left as it was): a path out of bounds stops the run whatever else failed,
  // and is never handed to another attempt to repair. Nothing of the agent's is committed either
  // way.
  const taken = takeChange(p, env);
  let change: ChangedPath[] | null = null;
  let outside: Outside[] = [];
  if ("change" in taken) {
    ({ change, outside } = taken);
    if (outside.length > 0) {
      const detail = outsideText(p, stepName, outside);
      if (
        verdict.cause === null ||
        (step.retry ?? []).includes(verdict.cause)
      ) {
        verdict = failure("out-of-bounds", detail);
      } else io.stderr(`winch step: ${detail}\n`);
      if (step.undoOutside && change !== null) {
        undoOutside(p, change, outside, beforeTree, io, env);
      }
    }
  } else if (verdict.cause === null) {
    verdict = failure("internal-error", taken.error);
  } else {
    io.stderr(`winch step: ${taken.error}\n`);
  }

  const reportedCostUsd = result?.reportedCostUsd ?? null;
  const publication = new Publication(p, stepName, io, env);
  publication.record.counters = countAttempt(
    p.record.counters,
    reportedCostUsd,
  );
  const agentVerdict = verdict;
  // Again, right before the plan check and the commit; the commit holds the bytes this read.
  let bytes: Buffer | null = null;
  if (verdict.cause === null) {
    const again = readArtifact(p.repoDir, artifact, before, fingerprint);
    verdict = again.verdict;
    bytes = again.content;
  }
  // Before anything is computed from the text (the stamp, the checks of it, its hash, what the
  // run reads from it), so that all of them are about the text winch commits (#95).
  if (bytes !== null) {
    const replaced = relativeBytes(bytes, p.relative);
    if (replaced !== bytes) {
      bytes = replaced;
      writeStampedBack(p.repoDir, artifact, bytes, io);
      change = change === null ? null : relisted(p.repoDir, change, artifact);
    }
  }
  if (bytes !== null && step.block !== undefined) {
    const stamped = judgeStamped(
      step,
      bytes,
      blockFields(step, p),
      `${p.itemDir}/${step.artifact}`,
      committedArtifact,
    );
    verdict = stamped.verdict;
    bytes = stamped.bytes;
    // `## Checks by winch` is winch's: what the agent wrote under it is dropped here, and winch's
    // own goes in after the checks ran.
    if (bytes !== null && step.checksReport) {
      bytes = Buffer.from(dropSections(bytes.toString("utf8"), CHECKS_SECTION));
    }
    if (bytes !== null) {
      writeStampedBack(p.repoDir, artifact, bytes, io);
      // The checks compare the working tree with the change as listed: the artifact as winch
      // wrote it back is what they start from.
      change = change === null ? null : relisted(p.repoDir, change, artifact);
    }
  }
  // A phase whose file says it cannot go on is not done, whatever the checks would say.
  let halt: PhaseStop | null = null;
  if (bytes !== null && verdict.cause === null && step.stop !== undefined) {
    halt = step.stop(bytes.toString("utf8"));
    if (halt !== null) {
      verdict = failure(
        "phase-stop",
        `${artifact} stops ${p.phase === null ? stepName : `phase ${p.phase}`}${halt.back ? " and sends the run back to plan" : ""}: ${halt.why}`,
      );
    }
  }
  // A step that answers in a file it does not write anew (the Decision: lines a fix writes into
  // review.md) has no block for winch to stamp: winch checks what the agent left. A file left as
  // it was is checked too, so that the next attempt learns what it lacks.
  let reviewCheck: string | null = null;
  if (
    step.check !== undefined &&
    step.block === undefined &&
    (verdict.cause === null || verdict.cause === "stale-artifact")
  ) {
    const raw = bytes ?? readArtifact(p.repoDir, artifact, null).content;
    if (raw !== null) {
      const left = relativeBytes(raw, p.relative);
      const problems = isUtf8(left)
        ? step.check(left.toString("utf8"), committedArtifact)
        : [`${artifact} is not UTF-8 text`];
      if (problems.length > 0) {
        reviewCheck = reviewCheckText(artifact, problems);
        if (verdict.cause === null) {
          verdict = failure("invalid-review", reviewCheck);
        }
      }
    }
  }
  let planResult: CompletenessResult | null = null;
  let published: string | null = null;
  if (bytes !== null && step.plan) {
    // The plan a pending publishing vouches for, left as it was: winch stamped it in the attempt
    // that wrote it, with what that attempt was given, and it is published with that stamp.
    const stamped = before?.vouched === true && hashOf(bytes) === before.sha256;
    const judged = judgePlan(
      p.requirements,
      bytes,
      stamped ? KEEP_STAMP : p.vision,
      `${p.itemDir}/${step.artifact}`,
      p.loaded.setup.checks,
    );
    verdict = judged.verdict;
    bytes = judged.bytes;
    if (judged.check !== null && bytes !== null) {
      planResult = resultOf(judged.check);
      writePlanBack(p.repoDir, artifact, bytes, io);
      // Only a plan that goes on to be committed has phases a run will reach.
      const human = planResult === "complete" ? judged.check.human : [];
      for (const line of human) {
        io.stderr(
          `winch step: a person checks this condition, so the run will stop once that phase is committed: ${line}\n`,
        );
      }
    }
  }
  // A step that runs checks: they run on the change as it stands and may only read it, so what is
  // committed is what they passed on.
  let checks: ChecksResult | null = null;
  let changeTree: string | null = null;
  let changedByChecks: string[] = [];
  let branchAgain = true;
  let unwrittenAgain: string[] = [];
  if (p.rules.checks && verdict.cause === null && change !== null) {
    try {
      changeTree = changeSnapshot(p, change, artifact, bytes, env);
      const limit = p.loaded.setup.limits.checkSeconds;
      // Listed after each command, so a change a later command undoes is seen too.
      const changedBy = new Map<string, ChangedPath>();
      let listError: Error | null = null;
      // The checks ran the agent's code: what they did to HEAD, the branch and winch's own files
      // is undone as after the agent, however they end: green, red, interrupted or with an
      // exception (#161).
      try {
        checks = await runChecks({
          commands: p.loaded.setup.checks,
          cwd: p.repoDir,
          env: checksEnv(env, p.loaded.setup),
          limitMs: limit * 1000,
          abort: stop.controller.signal,
          onRun: (run) => {
            io.stdout(`Check: ${run.command}: ${checkVerdict(run, limit)}\n`);
            try {
              for (const c of leftByChecks(p, change, env)) {
                changedBy.set(pathKey(c.raw), c);
              }
            } catch (error) {
              listError ??= error as Error;
            }
          },
        });
      } finally {
        branchAgain = restoreBranch(p, io, env);
        unwrittenAgain = restoreOwnFiles(held, io, "the checks");
        if (unwrittenAgain.includes(DEFAULT_JOURNAL)) journalWritten = false;
      }
      if (checks.interrupted) {
        abandon(p, io, env, {
          tree: changeTree,
          why: "it was interrupted while the checks ran",
          outside: [],
          checks: null,
        });
        io.stdout("Outcome: interrupted\n");
        return { kind: "interrupted", code: stop.report(io) };
      }
      if (listError !== null) throw listError;
      changedByChecks = [...changedBy.values()]
        .sort((a, b) => Buffer.compare(a.raw, b.raw))
        .map((c) => c.path);
      const changedText =
        changedByChecks.length === 0
          ? ""
          : `the checks changed ${changedByChecks.map((path) => JSON.stringify(path)).join(", ")}, and checks may only read`;
      if (!checks.green) {
        const red = checks.runs[checks.runs.length - 1];
        const environment =
          red !== undefined && checksFailure(red) === "environment";
        verdict = failure(
          environment ? "checks-environment" : "checks-failed",
          `${environment ? `the checks could not run as winch runs them (${red !== undefined && (red.exitCode === 137 || red.exitCode === 143) ? "a command was killed by a signal, exit 137 or 143, most likely by the environment" : "the shell could not run or find a command, or a signal winch did not send ended it"})` : "the checks were red"}: ${red === undefined ? "" : `${red.command}: ${checkVerdict(red, limit)}`}${changedText === "" ? "" : `; ${changedText}`}`,
        );
      } else if (changedText !== "") {
        verdict = failure("checks-failed", changedText);
      } else if (!branchAgain || unwrittenAgain.length > 0) {
        verdict = failure(
          "internal-error",
          branchAgain
            ? `winch could not write its own files again after the checks: ${unwrittenAgain.join(", ")}`
            : `winch could not put ${p.branch.branch} back where it started after the checks`,
        );
      }
    } catch (error) {
      const restoreText = !branchAgain
        ? `winch could not put ${p.branch.branch} back where it started after the checks`
        : unwrittenAgain.length > 0
          ? `winch could not write its own files again after the checks: ${unwrittenAgain.join(", ")}`
          : "";
      verdict = failure(
        "internal-error",
        restoreText === ""
          ? (error as Error).message
          : `${(error as Error).message}; ${restoreText}`,
      );
    }
  }
  if (bytes !== null && step.checksReport) {
    const limit = p.loaded.setup.limits.checkSeconds;
    const about = `of ${SETUP_PATH} from ${p.loaded.ref} at ${p.loaded.commit} after the agent exited`;
    const body =
      checks === null
        ? checksReport(
            p.loaded.setup.checks,
            null,
            about,
            limit,
            halt !== null
              ? halt.malformed === true
                ? "the phase's file holds no result winch can count"
                : `the phase stopped (its "## Stop" is not empty), so it cannot count as done`
              : `the attempt failed before them (${verdict.cause})`,
          )
        : checksReport(p.loaded.setup.checks, checks, about, limit);
    bytes = Buffer.from(stampChecks(bytes.toString("utf8"), p.relative(body)));
    // Only what is committed is written back: a green attempt's file, now; a stopped one's after
    // the tree is put back, below.
    if (verdict.cause === null)
      writeStampedBack(p.repoDir, artifact, bytes, io);
  }
  // The check, on the bytes as they would be committed: pushBranch() looks again, but a commit
  // refused there has to be taken out of the branch by a person, and an attempt refused here is
  // simply made again (#95).
  if (
    bytes !== null &&
    (verdict.cause === null || verdict.cause === "phase-stop")
  ) {
    const places = machinePathPlaces(artifact, bytes.toString("utf8"), p.paths);
    if (places.length > 0) {
      verdict = failure(
        "machine-path",
        `the attempt is not committed, because its file would name a path of this machine: ${machinePathText(places)}`,
      );
      planResult = null;
      halt = null;
    }
  }
  if (verdict.cause === null) {
    try {
      clearUnfinished(p.trace.root, p.unfinished);
    } catch (error) {
      io.stderr(
        `winch step: what an earlier attempt left for this one could not be removed: ${(error as Error).message}\n`,
      );
    }
  } else if (p.rules.code) {
    abandon(p, io, env, {
      tree:
        changeTree ?? (change === null ? null : agentTree(p, change, io, env)),
      why:
        verdict.cause === "phase-stop"
          ? `its ${step.artifact} stopped it: ${verdict.detail}`
          : `it failed (${verdict.cause}): ${verdict.detail}`,
      outside,
      checks:
        checks === null || (checks.green && changedByChecks.length === 0)
          ? null
          : checksText(
              checks,
              `of ${SETUP_PATH} from ${p.loaded.ref} at ${p.loaded.commit} after the agent of ${stepName} exited`,
              p.loaded.setup.limits.checkSeconds,
              changedByChecks,
            ),
      review: reviewCheck,
    });
    // The stopped phase's file stays in the item folder for a person and for the run, which
    // commits it; the change it stopped is in failed-attempt.patch.
    if (bytes !== null && verdict.cause === "phase-stop") {
      writeStampedBack(p.repoDir, artifact, bytes, io);
    }
  }
  if (bytes !== null && verdict.cause === "machine-path") {
    setRefusedAside(p, step, bytes, io, env);
  }
  // An attempt winch refused for what the agent left (a plan that is not complete, a path out
  // of bounds, red checks, a fix's review.md left as it was, which answers nothing) is neither
  // committed nor published: its record, with the attempt counted, stays in the working tree for
  // the next attempt.
  const notComplete =
    planResult === "incomplete" ||
    planResult === "open-question" ||
    verdict.cause === "invalid-review" ||
    (verdict.cause === "stale-artifact" &&
      (step.retry ?? []).includes("stale-artifact")) ||
    verdict.cause === "out-of-bounds" ||
    verdict.cause === "checks-failed" ||
    verdict.cause === "checks-environment" ||
    verdict.cause === "machine-path" ||
    verdict.cause === "phase-stop";
  let facts: ArtifactFacts | null = null;
  if (bytes !== null && verdict.cause === null && step.read !== undefined) {
    try {
      facts = step.read(bytes, p.requirements);
    } catch {
      // The run reads the artifact again from the branch and says there why it cannot.
      facts = null;
    }
  }
  const kept =
    !notComplete && facts !== null && step.uncommitted?.(facts) === true;
  if (p.clearStop && verdict.cause === null && !notComplete) {
    publication.record.stopped = null;
  }
  // The admission is committed with the review that admits, in the same commit: the record of a
  // plan review holds the admission of the last plan it judged, or none after request-changes.
  /** The phases the admitted plan no longer holds as done, whose unfinished files go with them. */
  let dropped: number[] = [];
  if (step.reviewsPlan && verdict.cause === null && !notComplete) {
    const admits =
      facts?.verdict === "approve" && p.planSha256 !== null && p.round !== null;
    publication.record.admission =
      admits && p.planSha256 !== null && p.round !== null
        ? { planSha256: p.planSha256, way: "review", round: p.round }
        : null;
    // The admitted plan decides which finished phases still count: the phases it names to do
    // again, and every phase after the earliest of them, are done again under it.
    if (admits && p.plan !== null) {
      const kept = keptPhases(
        publication.record.phases,
        p.requirements,
        p.plan,
      );
      if (kept.length !== publication.record.phases.length) {
        const done = kept.length;
        io.stderr(
          `winch step: the admitted plan keeps ${done === 0 ? "no phase" : done === 1 ? "phase 1" : `phases 1 to ${done}`} of the record as done; the run goes on with phase ${done + 1}\n`,
        );
        const still = new Set(kept.map((entry) => entry.phase));
        dropped = publication.record.phases
          .map((entry) => entry.phase)
          .filter((phase) => !still.has(phase));
        publication.record.phases = kept;
      }
    }
  }
  if (notComplete) {
    publication.keepInWorkingTree(
      planResult === "open-question"
        ? { reason: QUESTION_STOP, step: stepName, round: p.round }
        : null,
    );
  } else if (kept) {
    publication.keepInWorkingTree(null);
  } else {
    verdict = await publication.publish(
      attemptId,
      step,
      artifact,
      bytes,
      verdict,
      p.rules.commits === "change" ? change : null,
      asked && p.round !== null
        ? `Ask for runs in review round ${p.round} of item ${p.item.ref}`
        : undefined,
    );
    published = publication.tip;
    // The workflow learns that the review asked for runs, and which commit holds the request.
    if (asked && verdict.cause === null && publication.artifactCommitted) {
      announceRequest(env, publication.tip, io.stderr);
    }
    // A phase done again under another plan starts afresh: the patch of an attempt made under the
    // old plan is against another tree and another plan. The admission's commit decides, not its
    // push or pull request: the next run in this clone goes on from that commit.
    if (publication.artifactCommitted) {
      for (const phase of dropped) {
        try {
          clearUnfinished(
            p.trace.root,
            unfinishedDir(p.item.ref, "phase", phase, null),
          );
        } catch (error) {
          io.stderr(
            `winch step: what an attempt of phase ${phase} left could not be removed: ${(error as Error).message}\n`,
          );
        }
      }
    }
  }

  const cause = verdict.cause;
  const blocked = planResult === "open-question";
  const stopped = cause === "phase-stop";
  // Null when the journal cannot say what was recorded: the metrics comment is left as it was
  // rather than written from rows that are not there.
  let rows: ItemJournal | null = null;
  if (journalWritten) {
    try {
      recordEnd(journal, {
        attemptId,
        item: p.item.ref,
        tokens: result?.tokens ?? null,
        reportedCostUsd,
        ...(blocked || stopped
          ? { outcome: "blocked" as const }
          : cause === null
            ? { outcome: "completed" as const }
            : { outcome: "failed" as const, failureCause: cause }),
      });
    } catch (error) {
      io.stderr(
        `winch step: the end of attempt ${attemptId} could not be written to the journal: ${(error as Error).message}\n`,
      );
    }
    await collectRecords(journalAt, io.stderr, "winch step");
    // Only a pull request has a metrics comment; before the run opens one, the journal is not
    // read for it.
    if (publication.record.pullRequest !== null) {
      try {
        rows = await itemJournal(journalAt);
      } catch (error) {
        io.stderr(
          `winch step: the journal could not be read for the metrics comment: ${(error as Error).message}\n`,
        );
      }
    }
  } else {
    io.stderr(
      `winch step: the end of attempt ${attemptId} is not in the journal: winch appends only to a journal it wrote, and it could not write ${DEFAULT_JOURNAL} again\n`,
    );
  }
  if (!notComplete) {
    // An approve the step leaves uncommitted gets its comments too (#45): the advisory comment
    // is how a person sees the review. Their identifiers stay in the working tree's record,
    // uncommitted, and the next commit of the record carries them.
    const advisory =
      step.advisory === true &&
      !p.binding &&
      cause === null &&
      bytes !== null &&
      p.round !== null &&
      typeof facts?.verdict === "string"
        ? {
            round: p.round,
            verdict: facts.verdict,
            review: bytes,
            path: artifact,
            whole: kept
              ? `${artifact} in the working tree of the clone that ran the review, which commits nothing after an approve`
              : `${artifact} on ${p.branch.branch} at ${publication.tip}`,
          }
        : null;
    await publication.comments(
      attemptId,
      cause === null ? "completed" : `failed: ${cause}`,
      rows,
      advisory,
    );
    if (kept) publication.keepInWorkingTree(null);
    else publication.recordIdentifiers();
  }

  const cost =
    reportedCostUsd === null ? "unknown" : `$${reportedCostUsd} (reported)`;
  const pullRequest = publication.record.pullRequest;
  io.stdout(
    `${[
      blocked
        ? `Outcome: blocked (${QUESTION_STOP})`
        : stopped
          ? "Outcome: blocked (phase-stop)"
          : cause === null
            ? "Outcome: completed"
            : `Outcome: failed (${cause})`,
      `Artifact: ${artifact}`,
      `Cost: ${cost}`,
      ...(pullRequest === null ? [] : [`Pull request: ${pullRequest.url}`]),
      ...(asked && cause === null
        ? [
            `Runs: review round ${p.round} asks for runs in ${artifact} and gives no verdict yet; winch reproduce runs them on the head it judged, winch hand-back hands their output back, and the next attempt of the round judges with it`,
          ]
        : []),
      ...(p.binding && cause === null && typeof facts?.verdict === "string"
        ? [
            `Binding: the verdict ${facts.verdict} counts once winch publish-review publishes it as a native review of the pull request under ${p.loaded.setup.reviewer.identity}; no advisory comment is written`,
          ]
        : []),
    ].join("\n")}\n`,
  );
  if (blocked) {
    io.stderr(
      `winch step: ${verdict.detail}winch step: the step stopped for a person; the stop is in ${p.itemDir}/${RECORD_FILE} in the working tree, and ${artifact} stays there to be read; nothing was committed or published\n`,
    );
    return {
      kind: "question",
      code: 1,
      detail: verdict.detail,
      artifact: bytes ?? Buffer.alloc(0),
    };
  }
  if (planResult === "incomplete") {
    io.stderr(
      `winch step: ${verdict.detail}winch step: ${artifact} is not committed; the next attempt of ${stepName} gets completeness.txt with what is missing\n`,
    );
    return {
      kind: "failed",
      code: 1,
      cause: "incomplete-plan",
      detail: verdict.detail,
    };
  }
  if (cause === null) {
    return { kind: "completed", code: 0, commit: published, facts };
  }
  if (stopped && halt !== null) {
    io.stderr(
      `winch step: ${verdict.detail}\nwinch step: nothing of the phase's change was committed; ${artifact} stays in the working tree to be read, and the diff of the change is kept for the next attempt of this phase\n`,
    );
    return {
      kind: "phase-stop",
      code: 1,
      back: halt.back,
      malformed: halt.malformed === true,
      detail: halt.why,
      artifact: bytes ?? Buffer.alloc(0),
    };
  }
  if (
    cause === "invalid-review" ||
    (cause === "stale-artifact" && notComplete)
  ) {
    io.stderr(
      `winch step: ${verdict.detail.endsWith("\n") ? verdict.detail : `${verdict.detail}\n`}winch step: ${artifact} is not committed, and nothing was published; the record of this attempt is in ${p.itemDir}/${RECORD_FILE} in the working tree${cause === "stale-artifact" && reviewCheck === null ? "" : `, and the next attempt of ${stepName} gets review-check.txt with what is wrong`}\n`,
    );
    return { kind: "failed", code: 1, cause, detail: verdict.detail };
  }
  if (
    cause === "out-of-bounds" ||
    cause === "checks-failed" ||
    cause === "checks-environment" ||
    cause === "machine-path"
  ) {
    io.stderr(
      `winch step: ${verdict.detail}\nwinch step: nothing was committed or published; the record of this attempt is in ${p.itemDir}/${RECORD_FILE} in the working tree\n`,
    );
    return { kind: "failed", code: 1, cause, detail: verdict.detail };
  }
  io.stderr(`winch step: ${verdict.detail}\n`);
  // The agent's own words matter only when the agent's part failed.
  if (agentVerdict.cause !== null) {
    const tail = result?.stderrTail.trim() ?? "";
    if (tail !== "") io.stderr(`${tail.split("\n").slice(-20).join("\n")}\n`);
  }
  return { kind: "failed", code: 1, cause, detail: verdict.detail };
}

/** A path the agent changed outside the step's boundary, and why it is outside. */
interface Outside {
  path: string;
  why: string;
}

/**
 * What the agent changed against the attempt's start, winch's own files left out, and what of
 * it lies outside the step's boundary; or why the list could not be taken.
 */
function takeChange(
  p: Prepared,
  env: Env,
): { change: ChangedPath[]; outside: Outside[] } | { error: string } {
  try {
    const after = listChanges(
      p.repoDir,
      p.branch.start,
      env,
      notAgents(p.itemDir),
    );
    const change = changedSince(p.before, after, p.repoDir);
    const at: BoundaryAt = {
      rules: p.rules,
      itemDir: p.itemDir,
      phase: p.phase,
    };
    const outside = outOfBounds(change.map(forBoundary), at, (path) => {
      const was = fileAt(p.repoDir, p.branch.start, path, env);
      const now = readRegularFile(join(p.repoDir, path));
      if ("problem" in now) return `${path} is not a regular file now`;
      return decisionsOnly(
        path,
        was.kind === "file" ? was.content : null,
        now.content,
      );
    });
    return { change, outside };
  } catch (error) {
    return {
      error: `winch could not list what the agent changed: ${(error as Error).message}`,
    };
  }
}

/**
 * Puts each path the attempt changed outside the step's boundary back to what stood there before
 * the attempt (`before`, the tree of the start commit with what was uncommitted then), so that
 * neither a commit nor the next attempt holds what the agent or a check it ran wrote. Says on
 * stderr what it put back and what it could not.
 */
function undoOutside(
  p: Prepared,
  change: readonly ChangedPath[],
  outside: readonly Outside[],
  before: string | null,
  io: StepIo,
  env: Env,
): void {
  if (outside.length === 0) return;
  const paths = new Set(outside.map((o) => o.path));
  const undo = change.filter((c) => paths.has(c.path));
  const shown = undo.map((c) => JSON.stringify(c.path)).join(", ");
  if (before === null) {
    io.stderr(
      `winch step: what this attempt changed outside the boundary of ${p.stepName} stays in the working tree, since winch could not keep the tree as it stood before: ${shown}\n`,
    );
    return;
  }
  try {
    const problems = putPathsBack(p.repoDir, before, undo, env);
    for (const problem of problems) io.stderr(`winch step: ${problem}\n`);
    io.stderr(
      problems.length === 0
        ? `winch step: winch put back what this attempt changed outside the boundary of ${p.stepName}, as it stood before the attempt: ${shown}\n`
        : `winch step: winch put back only part of what this attempt changed outside the boundary of ${p.stepName} (${shown}): what the lines above name could not be put back and stays in the working tree for a person\n`,
    );
  } catch (error) {
    io.stderr(
      `winch step: what this attempt changed outside the boundary of ${p.stepName} could not be put back: ${(error as Error).message}\n`,
    );
  }
}

function outsideText(
  p: Prepared,
  stepName: string,
  outside: Outside[],
): string {
  const at: BoundaryAt = { rules: p.rules, itemDir: p.itemDir, phase: p.phase };
  return [
    `the agent changed ${outside.length === 1 ? "a path" : `${outside.length} paths`} outside the boundary of ${stepName}, which may change ${mayChange(at)}:`,
    ...outside.map((o) => `  ${JSON.stringify(o.path)}: ${o.why}`),
  ].join("\n");
}

/**
 * The tree of the start commit with the agent's change in it, as it stands now, before the
 * checks run: what they run on, and what a green attempt commits. The artifact's entry must hold
 * the bytes the artifact checks read.
 */
function changeSnapshot(
  p: Prepared,
  change: ChangedPath[],
  artifact: string,
  bytes: Buffer | null,
  env: Env,
): string {
  const entry = change.find((c) => c.path === artifact);
  if (
    bytes !== null &&
    entry !== undefined &&
    (entry.state.kind !== "file" || entry.state.sha256 !== hashOf(bytes))
  ) {
    throw new Error(`${artifact} changed after winch checked it`);
  }
  return treeWith(p.repoDir, p.branch.start, change, [], env);
}

/** The tree of the agent's change, or null, said on stderr, when it cannot be built. */
function agentTree(
  p: Prepared,
  change: ChangedPath[],
  io: StepIo,
  env: Env,
): string | null {
  try {
    return treeWith(p.repoDir, p.branch.start, change, [], env);
  } catch (error) {
    io.stderr(
      `winch step: the diff of this attempt could not be taken: ${(error as Error).message}\n`,
    );
    return null;
  }
}

/**
 * The paths the checks added, changed or removed in the working tree, ignored files and winch's
 * own files aside, against the change as the agent left it. Checks may only read: any such path
 * makes them red, and the put-back of the red attempt undoes it.
 */
function leftByChecks(
  p: Prepared,
  change: ChangedPath[],
  env: Env,
): ChangedPath[] {
  const after = listChanges(
    p.repoDir,
    p.branch.start,
    env,
    notAgents(p.itemDir),
  );
  return changedSince(change, after, p.repoDir);
}

/**
 * A step that changes code whose attempt did not finish leaves no change in the working tree:
 * winch keeps the attempt's diff (with why it did not finish and the paths out of bounds at its
 * top, which `git apply` passes over) and the output of red checks for the next attempt of the
 * same step, in the git directory, and puts every path git lists as changed back to the start
 * commit. Ignored files and winch's own files are not touched. Failures are said on stderr.
 */
function abandon(
  p: Prepared,
  io: StepIo,
  env: Env,
  left: {
    tree: string | null;
    why: string;
    outside: Outside[];
    checks: string | null;
    /** winch's check of the artifact the attempt left, for `review-check.txt`. */
    review?: string | null;
  },
): void {
  const start = p.branch.start;
  const kept: HandedFiles = {};
  try {
    const startTree = treeOf(p.repoDir, start, env);
    const diff =
      left.tree === null
        ? Buffer.alloc(0)
        : patchBetween(p.repoDir, startTree, left.tree, env);
    if (diff.length > 0 || left.outside.length > 0) {
      const header = [
        `winch: the diff of an unfinished attempt of ${p.stepName}${p.phase === null ? "" : ` ${p.phase}`}${p.round === null ? "" : ` in round ${p.round}`} for item ${p.item.ref}, against ${start}.`,
        `winch: the working tree was put back to that commit; it did not finish because ${left.why.split("\n")[0]}`,
        ...(left.outside.length === 0
          ? []
          : [
              "winch: these paths lie outside the step's boundary, and the next attempt must leave them alone:",
              ...left.outside.map(
                (o) => `winch:   ${JSON.stringify(o.path)}: ${o.why}`,
              ),
            ]),
        "",
      ].join("\n");
      kept["failed-attempt.patch"] = Buffer.concat([Buffer.from(header), diff]);
    }
    if (left.checks !== null) kept["checks.txt"] = Buffer.from(left.checks);
    if (left.review != null) {
      kept["review-check.txt"] = Buffer.from(left.review);
    }
  } catch (error) {
    io.stderr(
      `winch step: the diff of this attempt could not be written: ${(error as Error).message}\n`,
    );
  }
  try {
    keepUnfinished(p.trace.root, p.unfinished, kept);
  } catch (error) {
    io.stderr(
      `winch step: what this attempt leaves for the next one could not be kept: ${(error as Error).message}\n`,
    );
  }
  try {
    const startTree = treeOf(p.repoDir, start, env);
    const skip = notAgents(p.itemDir);
    const now = listChanges(p.repoDir, start, env, skip);
    const problems = putPathsBack(p.repoDir, startTree, now, env);
    for (const problem of problems) io.stderr(`winch step: ${problem}\n`);
    const still = listChanges(p.repoDir, start, env, skip);
    const files = Object.keys(kept);
    io.stderr(
      still.length === 0
        ? `winch step: the working tree is back at ${start}${files.length === 0 ? "" : `; the next attempt gets ${files.join(" and ")}`}\n`
        : `winch step: the working tree could not be put back at ${start} completely: ${still.map((c) => JSON.stringify(c.path)).join(", ")} still differ\n`,
    );
  } catch (error) {
    io.stderr(
      `winch step: the working tree could not be put back at ${start}: ${(error as Error).message}\n`,
    );
  }
}

/**
 * An artifact that still names a path of the machine does not stay in the item folder: the next
 * attempt, with the path replaced, may write the same text, and would be refused for having left
 * it as it was. The file the start commit holds goes back there, or none; the refused text is
 * kept in the git directory, where a person finds the line the message names.
 */
function setRefusedAside(
  p: Prepared,
  step: StepDefinition,
  bytes: Buffer,
  io: StepIo,
  env: Env,
): void {
  const path = `${p.unfinished}/${REFUSED_ARTIFACT}`;
  try {
    writeOwnFile(p.trace.root, path, bytes, { repair: true });
    io.stderr(
      `winch step: the refused text is kept as ${path} in the git directory, with the lines as named\n`,
    );
  } catch (error) {
    io.stderr(
      `winch step: the refused text could not be kept: ${(error as Error).message}\n`,
    );
  }
  const artifact = `${p.itemDir}/${step.artifact}`;
  try {
    removePath(p.repoDir, Buffer.from(artifact));
  } catch (error) {
    io.stderr(
      `winch step: the refused ${artifact} could not be removed: ${(error as Error).message}\n`,
    );
    return;
  }
  restoreCleared(p, step, env, io);
}

/**
 * The content of the artifact a completed attempt left whose publishing is still pending: an
 * attempt that leaves it as it is does not leave a stale artifact.
 */
function vouched(
  p: Prepared,
  stepName: string,
  step: StepDefinition,
): string | null {
  const pending = p.record.publishing;
  return pending !== null &&
    pending.step === stepName &&
    pending.artifact === step.artifact
    ? pending.sha256
    : null;
}

/**
 * Writes each of winch's own files again from what winch holds, each on its own, as a new file
 * that replaces whatever the agent left there, so nothing the agent did to them reaches a
 * commit or the journal. Says on stderr which ones the agent had changed and which ones winch
 * could not write; returns the latter.
 */
function restoreOwnFiles(
  held: OwnFile[],
  io: StepIo,
  who = "the agent",
): string[] {
  const unwritten: string[] = [];
  for (const file of held) {
    try {
      const intact = ownFileIntact(file.root, file.path, file.content);
      const removed = writeOwnFile(file.root, file.path, file.content, {
        repair: true,
      });
      if (intact) continue;
      const how =
        removed.length > 0
          ? `removed ${removed.join(", ")}, which stood in the way, and wrote it again`
          : "wrote it again";
      io.stderr(
        `winch step: ${who} changed winch's own file ${file.shown}; winch ${how} as it holds it\n`,
      );
    } catch (error) {
      unwritten.push(file.shown);
      io.stderr(
        `winch step: winch could not write its own file ${file.shown} again: ${(error as Error).message}\n`,
      );
    }
  }
  return unwritten;
}

/**
 * Puts HEAD and the item branch back on the commit winch started the attempt from, and the
 * index with them, when the agent moved any of them: a commit, a checkout or a reset of the
 * agent never reaches a push. What the agent committed stays in the clone's objects, and
 * stderr names it. False when winch could not.
 */
function restoreBranch(p: Prepared, io: StepIo, env: Env): boolean {
  const name = p.branch.branch;
  const ref = `refs/heads/${name}`;
  const start = p.branch.start;
  try {
    const found: string[] = [];
    const tip = gitQuiet(
      p.repoDir,
      ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      env,
    );
    if (tip !== start) {
      found.push(
        tip === null ? `${name} was deleted` : `${name} was moved to ${tip}`,
      );
      gitOrFail(
        p.repoDir,
        ["update-ref", ref, start],
        `cannot put ${name} back at ${start}`,
        env,
      );
    }
    const head = gitQuiet(p.repoDir, ["symbolic-ref", "--quiet", "HEAD"], env);
    if (head !== ref) {
      const detached = gitQuiet(
        p.repoDir,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        env,
      );
      found.push(
        head === null
          ? `HEAD was detached at ${detached ?? "no commit"}`
          : `HEAD was on ${head.replace(/^refs\/heads\//, "")}`,
      );
      gitOrFail(
        p.repoDir,
        ["symbolic-ref", "HEAD", ref],
        `cannot put HEAD back on ${name}`,
        env,
      );
    }
    if (found.length === 0) return true;
    gitOrFail(
      p.repoDir,
      ["reset", "--quiet"],
      `cannot put the index back at ${start}`,
      env,
    );
    io.stderr(
      `winch step: during the attempt ${found.join(", ")}; winch put HEAD, ${name} and the index back at ${start} and publishes only its own commits (what the agent committed stays in this clone's objects; the working tree is left as it is)\n`,
    );
    return true;
  } catch (error) {
    io.stderr(
      `winch step: winch could not put ${name} back where the attempt started: ${(error as Error).message}\n`,
    );
    return false;
  }
}

/**
 * Everything that happens to an ended attempt on the branch, the pull request and in the
 * tracker. `record` is the record winch holds and writes; the agent never touches it.
 */
/** The advisory comment a completed review attempt writes (`StepDefinition.advisory`). */
interface Advisory {
  round: number;
  verdict: string;
  /** The artifact as winch stamped it. */
  review: Buffer;
  /** The artifact's path from the repository root. */
  path: string;
  /** Where the whole artifact is, for a comment the host's limit cut. */
  whole: string;
}

class Publication {
  readonly record: ExecutionRecord;
  readonly #p: Prepared;
  readonly #step: string;
  readonly #io: StepIo;
  readonly #env: Env;
  /** The commit the branch is at now. */
  #tip: string;
  /** The record text in `#tip`; null when no commit of this run holds a record yet. */
  #committedRecord: string | null = null;
  /** False once a push of this run failed. */
  #pushes = true;
  #artifactCommitted = false;

  /** The commit the branch is at now. */
  get tip(): string {
    return this.#tip;
  }

  /** Whether `publish()` committed the artifact, also when its push or pull request then failed. */
  get artifactCommitted(): boolean {
    return this.#artifactCommitted;
  }

  constructor(p: Prepared, step: string, io: StepIo, env: Env) {
    this.#p = p;
    this.#step = step;
    this.#io = io;
    this.#env = env;
    this.#tip = p.branch.start;
    this.record = structuredClone(p.record);
  }

  /**
   * Commits and pushes after every ended attempt; a completed attempt fails with
   * `publish-failed` when its commit or push fails. No step opens a pull request: the run's
   * action `pull-request` does, after the last phase (src/pull-request.ts). After a failed
   * attempt only winch's own files are committed, and a failed push is reported only.
   */
  async publish(
    attemptId: string,
    step: StepDefinition,
    artifact: string,
    bytes: Buffer | null,
    verdict: Verdict,
    change: ChangedPath[] | null = null,
    message?: string,
  ): Promise<Verdict> {
    const p = this.#p;
    if (verdict.cause !== null || bytes === null) {
      this.#commitAndPush(
        this.#ownFiles(),
        `Record a failed ${this.#step} attempt for item ${p.item.ref}`,
      );
      return verdict;
    }

    this.record.publishing = {
      attempt: attemptId,
      step: this.#step,
      artifact: step.artifact,
      sha256: hashOf(bytes),
    };
    let committed = false;
    try {
      if (change === null) {
        this.#commit(
          [...this.#ownFiles(), { path: artifact, content: bytes }],
          message ?? `Add the ${this.#step} of item ${p.item.ref}`,
        );
        committed = true;
        this.#artifactCommitted = true;
      } else {
        // The whole change within the boundary, with winch's own files and the artifact as winch
        // read and stamped it, whatever the working tree holds at its path now.
        this.#commit(
          [...this.#ownFiles(), { path: artifact, content: bytes }],
          p.phase === null
            ? `Add the ${this.#step} of item ${p.item.ref}`
            : `Add phase ${p.phase} of item ${p.item.ref}`,
          change.filter((entry) => entry.path !== artifact),
        );
        committed = true;
        this.#artifactCommitted = true;
        // The record's own commit names it: a second commit, made with the identifiers below.
        const phase = this.record.phases.find((e) => e.phase === p.phase);
        if (phase !== undefined) {
          phase.commit = this.#tip;
          // With the commit, never after it: origin must not hold a finished phase whose check
          // by a person nothing asks for (#162).
          const plan = p.plan?.toString("utf8") ?? "";
          phase.humanCheck =
            humanConditions(plan, phase.phase).length > 0 ? "due" : null;
        }
      }
      pushBranch(
        p.repoDir,
        p.branch.branch,
        this.#tip,
        pushCheck(p),
        this.#env,
      );
    } catch (error) {
      this.#pushes = false;
      if (!committed) this.#withoutTheArtifact();
      return failure("publish-failed", (error as Error).message);
    }
    this.record.publishing = null;
    return verdict;
  }

  /**
   * For an attempt whose plan is not complete: nothing is committed, pushed or posted, and the
   * record, with the attempt counted and the stop when there is one, goes into the working tree
   * only, with its trace, as the budget stop does it. A write that fails is said on stderr.
   */
  keepInWorkingTree(stopped: ExecutionRecord["stopped"]): void {
    const p = this.#p;
    if (stopped !== null) this.record.stopped = stopped;
    const path = `${p.itemDir}/${RECORD_FILE}`;
    try {
      const untraced = writeRecord(
        p.repoDir,
        p.trace,
        path,
        serializeRecord(this.record),
        this.#env,
        { repair: true },
      );
      if (untraced !== null) this.#io.stderr(`winch step: ${untraced}\n`);
    } catch (error) {
      this.#io.stderr(
        `winch step: the record of this attempt could not be written into ${path}: ${(error as Error).message}\n`,
      );
    }
  }

  /**
   * The state comment, the metrics comment when a pull request exists and the journal could be
   * read (`journal` not null), and the round's advisory comment of a review. Never fails.
   */
  async comments(
    attemptId: string,
    outcome: string,
    journal: ItemJournal | null,
    advisory: Advisory | null = null,
  ): Promise<void> {
    const p = this.#p;
    const content = stateContent({
      item: p.item,
      step: this.#step,
      attemptId,
      outcome,
      branch: p.branch.branch,
      record: this.record,
      at: new Date().toISOString(),
    });
    this.record.stateComment = await this.#write(
      `the state comment on item ${p.item.ref}`,
      this.record.stateComment,
      (id) => p.tracker.writeStateComment(p.item.ref, content, id),
    );
    const pull = this.record.pullRequest;
    if (pull === null) {
      if (advisory !== null) {
        this.#io.stderr(
          `winch step: the record of item ${p.item.ref} holds no pull request, so the advisory comment of review round ${advisory.round} is not written\n`,
        );
      }
      return;
    }
    if (journal === null) {
      this.#io.stderr(
        pull.metricsComment === null
          ? `winch step: the metrics comment on ${pull.url} is not written without the journal; the next step that can read it writes it\n`
          : `winch step: the metrics comment on ${pull.url} is left as it was without the journal\n`,
      );
    } else {
      const metrics = metricsContent(p.item.ref, this.record.counters, journal);
      pull.metricsComment = await this.#write(
        `the metrics comment on ${pull.url}`,
        pull.metricsComment,
        (id) => p.host.writeComment(pull.id, metrics, id),
      );
    }
    if (advisory === null) return;
    const review = advisoryContent(
      {
        item: p.item.ref,
        round: advisory.round,
        verdict: advisory.verdict,
        commit: p.branch.start,
        review: advisory.review,
        path: advisory.path,
        whole: advisory.whole,
      },
      (candidate) => p.host.commentFits(candidate),
    );
    const known =
      pull.reviewComments.find((entry) => entry.round === advisory.round)?.id ??
      null;
    const id = await this.#write(
      `the advisory comment of review round ${advisory.round} on ${pull.url}`,
      known,
      (stored) => p.host.writeComment(pull.id, review, stored),
      // No later step writes a round's advisory comment; only that round reviewed again does.
      `a review of round ${advisory.round} run again writes it`,
    );
    if (id === null || id === known) return;
    pull.reviewComments = [
      ...pull.reviewComments.filter((entry) => entry.round !== advisory.round),
      { round: advisory.round, id },
    ].sort((a, b) => a.round - b.round);
  }

  /**
   * Commits and pushes the record again when this run learned an identifier after its push,
   * so that a run in another clone finds the same comments and pull request.
   */
  recordIdentifiers(): void {
    if (this.#committedRecord === serializeRecord(this.record)) return;
    const p = this.#p;
    try {
      this.#commit(
        [this.#recordFile()],
        `Record the publishing of item ${p.item.ref}`,
      );
      if (this.#pushes) {
        pushBranch(
          p.repoDir,
          p.branch.branch,
          this.#tip,
          pushCheck(p),
          this.#env,
        );
      }
    } catch (error) {
      this.#io.stderr(
        `winch step: the execution record with the new identifiers did not reach origin: ${(error as Error).message}; a run in another clone will not find them\n`,
      );
    }
  }

  /** Writes a comment by its stored identifier; one that is gone is written anew. */
  async #write(
    what: string,
    id: string | null,
    write: (id: string | null) => Promise<string>,
    later = "the next step writes it",
  ): Promise<string | null> {
    let failed: unknown;
    try {
      return await write(id);
    } catch (error) {
      failed = error;
    }
    if (id !== null && (failed as { kind?: unknown }).kind === "not-found") {
      this.#io.stderr(
        `winch step: ${what} (${id}) cannot be found; winch writes a new one\n`,
      );
      try {
        return await write(null);
      } catch (error) {
        failed = error;
      }
    }
    this.#io.stderr(
      `winch step: ${what} was not written: ${(failed as Error).message}; ${later}\n`,
    );
    return id;
  }

  #ownFiles(): FileToCommit[] {
    const p = this.#p;
    return [
      { path: `${p.itemDir}/${REQUIREMENTS_FILE}`, content: p.requirements },
      this.#recordFile(),
    ];
  }

  #recordFile(): FileToCommit {
    const p = this.#p;
    return {
      path: `${p.itemDir}/${RECORD_FILE}`,
      content: serializeRecord(this.record),
    };
  }

  #commit(
    files: FileToCommit[],
    message: string,
    change: ChangedPath[] | null = null,
  ): void {
    const p = this.#p;
    const record = serializeRecord(this.record);
    this.#writeWorkingRecord();
    if (change === null) {
      this.#tip = commitFiles(
        p.repoDir,
        p.branch.branch,
        this.#tip,
        files,
        message,
        this.#env,
      );
    } else {
      const tree = treeWith(
        p.repoDir,
        this.#tip,
        change,
        files.map((file) => ({
          path: file.path,
          content: Buffer.from(file.content),
        })),
        this.#env,
      );
      this.#tip = commitTree(
        p.repoDir,
        p.branch.branch,
        this.#tip,
        tree,
        message,
        this.#env,
      );
    }
    this.#committedRecord = record;
  }

  /**
   * After the commit that carries the artifact failed: what this attempt put into the record
   * because of the artifact goes back to the start of the attempt, in memory and in the working
   * tree, before any later commit of the record. An admission is committed with the review that
   * admits or not at all.
   */
  #withoutTheArtifact(): void {
    const { admission, phases } = this.#p.record;
    if (
      JSON.stringify([this.record.admission, this.record.phases]) ===
      JSON.stringify([admission, phases])
    ) {
      return;
    }
    this.record.admission = structuredClone(admission);
    this.record.phases = structuredClone(phases);
    this.#writeWorkingRecord();
  }

  /** The record from memory into the working tree; a write that fails is said on stderr. */
  #writeWorkingRecord(): void {
    const p = this.#p;
    const path = `${p.itemDir}/${RECORD_FILE}`;
    try {
      const untraced = writeRecord(
        p.repoDir,
        p.trace,
        path,
        serializeRecord(this.record),
        this.#env,
        {
          repair: true,
        },
      );
      if (untraced !== null) this.#io.stderr(`winch step: ${untraced}\n`);
    } catch (error) {
      // The commit takes the record from memory; only the working tree's copy is stale.
      this.#io.stderr(
        `winch step: winch could not write ${path} in the working tree: ${(error as Error).message}; the commit holds it\n`,
      );
    }
  }

  #commitAndPush(files: FileToCommit[], message: string): void {
    const p = this.#p;
    try {
      this.#commit(files, message);
      pushBranch(
        p.repoDir,
        p.branch.branch,
        this.#tip,
        pushCheck(p),
        this.#env,
      );
    } catch (error) {
      this.#pushes = false;
      this.#io.stderr(
        `winch step: the record of this attempt did not reach origin: ${(error as Error).message}\n`,
      );
    }
  }
}

/**
 * The artifact before the attempt, when it was a regular file: its fingerprint, the SHA-256 of
 * its exact bytes, and whether those bytes are the ones a pending publishing vouches for.
 */
export interface Before {
  fingerprint: string;
  sha256: string;
  vouched: boolean;
}

export function snapshot(
  path: string,
  fingerprint: (content: Buffer) => string,
  vouched: string | null,
): Before | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    const content = readRegular(path);
    const sha256 = hashOf(content);
    return {
      fingerprint: fingerprint(content),
      sha256,
      vouched: sha256 === vouched,
    };
  } catch {
    return null;
  }
}

function readRegular(path: string): Buffer {
  const read = readRegularFile(path);
  if ("problem" in read) throw new OwnFileError(`${path}: ${read.problem}`);
  return read.content;
}

function hashOf(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * What the "differs from before the attempt" rule compares. For a plan it leaves out every
 * `## Vision` section, which is winch's: the stamp of an earlier attempt cannot make an
 * unchanged plan fresh, and an agent that writes the same plan without it has not changed it.
 */
export function fingerprintOf(
  step: StepDefinition,
): (content: Buffer) => string {
  if (step.block !== undefined) {
    // winch's block is winch's, and so is `## Checks by winch`: the agent's text decides.
    const agents = step.checksReport ? agentText : withoutBlock;
    return (content) =>
      isUtf8(content)
        ? hashOf(Buffer.from(agents(content.toString("utf8"))))
        : hashOf(content);
  }
  if (!step.plan) return hashOf;
  return (content) =>
    hashOf(Buffer.from(stampVision(content.toString("utf8"), null)));
}

export type Verdict = { cause: FailureCause | null; detail: string };

/** For `judgePlan`: the plan already carries the stamp of the attempt that wrote it. */
export const KEEP_STAMP = Symbol("keep the stamp");

function failure(cause: FailureCause, detail: string): Verdict {
  return { cause, detail };
}

/**
 * What winch makes of a plan that passed the artifact checks: the plan with winch's `## Vision`
 * (the path of the vision file the attempt was given, or `none in repo`; with `KEEP_STAMP`,
 * the plan as it is) and the completeness check of that text against the requirements. A plan that is not UTF-8 is not a plan winch
 * can rewrite, so it is a `wrong-artifact` and is not checked. An incomplete plan is a
 * failure, `incomplete-plan`; a plan with open questions is no failure, and its detail is the
 * questions.
 */
export function judgePlan(
  requirements: Buffer,
  agentBytes: Buffer,
  vision: string | null | typeof KEEP_STAMP,
  artifact: string,
  checks?: readonly string[],
): {
  verdict: Verdict;
  bytes: Buffer | null;
  check: ReturnType<typeof checkCompleteness> | null;
} {
  if (!isUtf8(agentBytes)) {
    return {
      verdict: failure("wrong-artifact", `${artifact} is not UTF-8 text`),
      bytes: null,
      check: null,
    };
  }
  const bytes =
    vision === KEEP_STAMP
      ? agentBytes
      : Buffer.from(stampVision(agentBytes.toString("utf8"), vision));
  const check = checkCompleteness(
    requirements.toString("utf8"),
    bytes.toString("utf8"),
    checks,
  );
  const result = resultOf(check);
  const detail = result === "complete" ? "" : completenessText(check);
  return {
    verdict:
      result === "incomplete"
        ? failure("incomplete-plan", detail)
        : { cause: null, detail },
    bytes,
    check,
  };
}

/**
 * Puts the plan winch judged, with its `## Vision`, into the working tree, so what a person
 * reads there and what the next attempt starts from is what winch checked and committed. A
 * write that fails is said on stderr; the commit takes the bytes from memory.
 */
function writePlanBack(
  repoDir: string,
  artifact: string,
  bytes: Buffer,
  io: StepIo,
): void {
  try {
    writeOwnFile(repoDir, artifact, bytes);
  } catch (error) {
    io.stderr(
      `winch step: winch could not write ${artifact} with its ## Vision into the working tree: ${(error as Error).message}\n`,
    );
  }
}

/** The values of the step's block fields for this attempt. */
function blockFields(step: StepDefinition, p: Prepared): [string, string][] {
  return (step.block ?? []).map((field) => {
    if (field === "profile") return [field, JSON.stringify(p.resolved.name)];
    if (field === "commit") return [field, p.branch.start];
    const value =
      field === "round"
        ? p.round
        : field === "phase"
          ? p.phase
          : field === "attempt"
            ? attemptOfPhase(p.record, p.phase)
            : p.planSha256;
    if (value === null) {
      throw new Error(`the step ${p.stepName} has no ${field} for its block`);
    }
    return [field, String(value)];
  });
}

/**
 * The number of an attempt within its phase: 1, and one more for each fix attempt the record
 * counts for the phase when the attempt starts. Null without a phase.
 */
export function attemptOfPhase(
  record: ExecutionRecord,
  phase: number | null,
): number | null {
  if (phase === null) return null;
  return (
    1 + (record.phases.find((entry) => entry.phase === phase)?.fixAttempts ?? 0)
  );
}

/**
 * The finished phases that still count under a newly admitted plan: those before the earliest
 * phase it names under `## Phases to do again`, and within its count of phases. A phase under way
 * is dropped too: under the new plan it is a phase not begun.
 */
export function keptPhases(
  phases: readonly PhaseRecord[],
  requirements: Buffer,
  plan: Buffer,
): PhaseRecord[] {
  const text = plan.toString("utf8");
  const { redo } = checkCompleteness(requirements.toString("utf8"), text);
  const first = Math.min(...redo, phaseCount(text) + 1);
  return phases
    .filter((entry) => entry.commit !== null && entry.phase < first)
    .map((entry) => ({ ...entry }));
}

/**
 * The change with the artifact's entry as the working tree holds it now: after winch wrote its
 * stamp back, so the checks, which may only read, start from that.
 */
function relisted(
  repoDir: string,
  change: ChangedPath[],
  artifact: string,
): ChangedPath[] {
  return change.map((entry) =>
    entry.path === artifact
      ? { ...entry, state: stateAt(repoDir, entry.raw) }
      : entry,
  );
}

/**
 * What winch makes of an artifact whose step has a block: the agent's text with winch's block at
 * its start, and the step's check of it. Not UTF-8 is a `wrong-artifact`, since winch cannot
 * write its block into it; a check that finds something is an `invalid-review`.
 */
export function judgeStamped(
  step: StepDefinition,
  agentBytes: Buffer,
  fields: readonly (readonly [string, string])[],
  artifact: string,
  committed: string | null = null,
): { verdict: Verdict; bytes: Buffer | null; problems: string[] } {
  if (!isUtf8(agentBytes)) {
    return {
      verdict: failure("wrong-artifact", `${artifact} is not UTF-8 text`),
      bytes: null,
      problems: [],
    };
  }
  const stamped = stampBlock(agentBytes.toString("utf8"), fields);
  const problems = step.check?.(stamped, committed) ?? [];
  return {
    verdict:
      problems.length === 0
        ? { cause: null, detail: "" }
        : failure("invalid-review", reviewCheckText(artifact, problems)),
    bytes: Buffer.from(stamped),
    problems,
  };
}

/**
 * Puts the artifact with winch's block into the working tree, so what a person reads there and
 * what the next attempt finds is what winch checked and committed. A write that fails is said on
 * stderr; the commit takes the bytes from memory.
 */
function writeStampedBack(
  repoDir: string,
  artifact: string,
  bytes: Buffer,
  io: StepIo,
): void {
  try {
    writeOwnFile(repoDir, artifact, bytes);
  } catch (error) {
    io.stderr(
      `winch step: winch could not write ${artifact} with its block into the working tree: ${(error as Error).message}\n`,
    );
  }
}

/**
 * `completeness.txt` for an attempt of a plan step, computed by winch at the start from the plan
 * the last attempt left in the item folder, against the requirements of this attempt: nothing
 * the agent wrote stands as winch's verdict. A plan that is absent, fails the artifact checks,
 * is not UTF-8 or is complete gives no file.
 */
function planHandOver(step: StepDefinition): (at: HandOver) => HandedFiles {
  return (at) => {
    const read = readArtifact(
      at.repoDir,
      `${at.branch.folder}/${step.artifact}`,
      null,
    );
    if (read.content === null || !isUtf8(read.content)) return {};
    const check = checkCompleteness(
      at.requirements.toString("utf8"),
      read.content.toString("utf8"),
      at.loaded.setup.checks,
    );
    return resultOf(check) === "complete"
      ? {}
      : { "completeness.txt": Buffer.from(completenessText(check)) };
  };
}

/** The mechanical checks: the agent ended well, and it wrote the declared file with content. */
export function judge(
  result: LaunchResult,
  repoDir: string,
  artifact: string,
  before: Before | null,
  fingerprint: (content: Buffer) => string = hashOf,
): Verdict {
  if (result.launchError !== null) {
    return failure(
      "launch-failed",
      `the agent could not be started: ${result.launchError}`,
    );
  }
  if (result.exitCode !== 0) {
    const how =
      result.signal === null
        ? `exited with ${result.exitCode}`
        : `was stopped by ${result.signal}`;
    return failure("agent-exit", `the agent ${how}`);
  }
  if (result.reportedError !== null) {
    return failure(
      "agent-error",
      `the agent reported an error: ${result.reportedError}`,
    );
  }
  return readArtifact(repoDir, artifact, before, fingerprint).verdict;
}

/**
 * The artifact must be a regular text file with content, lie under the repository's item
 * folders with no symbolic link on the way (the walk starts at the root git reports, which is
 * already resolved, so a walk without links stays inside), have no other hard link, and differ
 * from what was there before the attempt as `fingerprint` sees it, unless what was there is the
 * artifact of a completed attempt whose publishing is still pending (`Before.vouched`). The
 * bytes are read once, from the
 * descriptor the checks looked at; they are what publishing commits.
 */
export function readArtifact(
  repoDir: string,
  artifact: string,
  before: Before | null,
  fingerprint: (content: Buffer) => string = hashOf,
): { verdict: Verdict; content: Buffer | null } {
  const refuse = (cause: FailureCause, detail: string) => ({
    verdict: failure(cause, detail),
    content: null,
  });
  const wrong = (why: string) => refuse("wrong-artifact", `${artifact} ${why}`);
  const parts = artifact.split("/");
  let path = repoDir;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const shown = parts.slice(0, index + 1).join("/");
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(path);
    } catch {
      return refuse("no-artifact", `${artifact} was not written`);
    }
    if (stat.isSymbolicLink()) {
      return wrong(`is not the declared file: ${shown} is a symbolic link`);
    }
    if (index < parts.length - 1 && !stat.isDirectory()) {
      return wrong(`is not the declared file: ${shown} is not a directory`);
    }
  }
  let read: ReturnType<typeof readRegularFile>;
  try {
    read = readRegularFile(path);
  } catch {
    return refuse("no-artifact", `${artifact} was not written`);
  }
  if ("problem" in read) {
    return wrong(
      read.problem === "link"
        ? `is not the declared file: ${artifact} is a symbolic link`
        : "is not a regular file",
    );
  }
  const { content, links } = read;
  if (links > 1) {
    return wrong("has other hard links, so it may be a file outside the item");
  }
  if (content.includes(0)) {
    return wrong("is not a text file: it holds NUL bytes");
  }
  if (content.toString("utf8").trim() === "") {
    return refuse("empty-artifact", `${artifact} is empty`);
  }
  if (
    before !== null &&
    !before.vouched &&
    before.fingerprint === fingerprint(content)
  ) {
    return refuse(
      "stale-artifact",
      `${artifact} has the same content as before this attempt; the agent did not write it`,
    );
  }
  return { verdict: { cause: null, detail: "" }, content };
}

/** What an attempt's agent is told, in the prompt and in its `WINCH_*` variables. */
export interface AttemptPrompt {
  stepName: string;
  step: StepDefinition;
  itemRef: string;
  repoDir: string;
  /** Relative to the repository root, with `/` separators. */
  itemDir: string;
  skillFile: string;
  inputDir: string;
  inputLines: readonly string[];
  phase: number | null;
  round: number | null;
  /** The commands the agent may run, from `attemptTools()`. */
  commands: readonly string[];
  /** The setup's checks the agent may not run, from `attemptTools()`. */
  withheld?: readonly string[];
  /** Whether winch runs the setup's checks after this step's agent (`StepRules.checks`). */
  checksAfter?: boolean;
  /** For a plan written again because a phase sent the run back: that phase. */
  backFrom?: number | null;
  /** On CI with `StepDefinition.hostChecks`: no shell, the required checks as what was run. */
  hostChecks?: boolean;
  /**
   * On CI with `StepDefinition.asks`: whether the round may still ask for runs (`open`) or asked
   * already (`used`).
   */
  asks?: "open" | "used";
}

export function stepPrompt(a: AttemptPrompt): string {
  return [
    `You are running the winch step "${a.stepName}" for item ${a.itemRef}. Scope: ${a.step.scope}.`,
    `Read the skill file ${a.skillFile} first and follow it.`,
    `Item folder: ${a.itemDir}/ (relative to the working directory).`,
    `Requirements: ${a.itemDir}/${REQUIREMENTS_FILE}`,
    ...(a.phase === null ? [] : [`Phase: ${a.phase}`]),
    ...(a.round === null ? [] : [`Review round: ${a.round}`]),
    ...(a.backFrom == null ? [] : [backLine(a.itemDir, a.backFrom)]),
    ...a.inputLines,
    ...(a.commands.length === 0
      ? []
      : [
          "Commands you may run, each exactly as written, with nothing added, chained or piped:",
          ...a.commands.map((command) => `  ${command}`),
        ]),
    ...(a.hostChecks === true
      ? [
          "This attempt runs on CI: you have no shell and run nothing. What was run is the result of the pull request's required checks in required-checks.txt; write it under ## Ran.",
        ]
      : []),
    ...(a.asks === "open"
      ? [
          `This round may ask once for commands to be run on the head you judge, in a job without a token: instead of ${a.step.artifact}, write ${a.itemDir}/${REQUEST_FILE} as the skill says (at most 3 commands and 3 files), and the next attempt of this round gets their output as runs.txt.`,
        ]
      : a.asks === "used"
        ? [
            `This round asked for runs already and may not ask again: runs.txt holds their output, or says that they did not happen; judge with it, or without them.`,
          ]
        : []),
    ...(a.withheld === undefined || a.withheld.length === 0
      ? []
      : [
          a.checksAfter === false
            ? "Checks of the setup you may not run, and winch does not run them after this step either: what only one of them would show has not been shown; say so in your file, naming the check, and do not take it as met:"
            : "Checks winch runs itself after you, which you may not run: a condition one of them shows is left to winch's checks after the agent; name the check, do not mark the condition met:",
          ...a.withheld.map((command) => `  ${command}`),
        ]),
    `The step is complete when ${a.itemDir}/${a.step.artifact} is written.`,
    "Do not commit, push or comment on the item: winch does that.",
  ].join("\n");
}

/** What a plan written again after a phase's stop is told about that phase. */
function backLine(itemDir: string, phase: number): string {
  const done =
    phase === 1
      ? "No phase is done."
      : phase === 2
        ? "Phase 1 is done."
        : `Phases 1 to ${phase - 1} are done.`;
  return `Sent back by phase ${phase}: ${itemDir}/phases/${phase}.md says under "## Stop" why the plan cannot be carried out as it stands. ${done}`;
}

export function agentVars(a: AttemptPrompt): Record<string, string> {
  return {
    WINCH_STEP: a.stepName,
    WINCH_ITEM: a.itemRef,
    WINCH_ITEM_DIR: join(a.repoDir, a.itemDir),
    WINCH_SKILL_FILE: a.skillFile,
    WINCH_SCOPE: a.step.scope,
    WINCH_INPUT_DIR: a.inputDir,
    // Left out, not empty, for a step without a phase or a round.
    ...(a.phase === null ? {} : { WINCH_PHASE: String(a.phase) }),
    ...(a.round === null ? {} : { WINCH_ROUND: String(a.round) }),
  };
}

/** The `requirements.md` the take committed on the item branch, byte for byte. */
function committedRequirements(
  repoDir: string,
  branch: ItemBranch,
  itemDir: string,
  env: Env,
): Buffer {
  const path = `${itemDir}/${REQUIREMENTS_FILE}`;
  const entry = fileAt(repoDir, branch.start, path, env);
  if (entry.kind === "file") return entry.content;
  throw new StepError(
    entry.kind === "absent"
      ? `${branch.branch} holds no ${path}: the item is not taken`
      : `${path} on ${branch.branch} cannot be read: ${entry.what}`,
  );
}

export function defaultTracker(
  context: StepContext,
): (loaded: LoadedSetup, repoDir: string) => Tracker {
  return (loaded, repoDir) => {
    const { tool, signals } = loaded.setup.tracker;
    if (tool !== "github") {
      throw new StepError(`tracker.tool ${tool} has no adapter yet`);
    }
    const { owner, repo } = githubRepository(repoDir, context.env);
    const { env } = context;
    return new GitHubTracker({
      owner,
      repo,
      signals,
      env,
      ...(context.fetch === undefined ? {} : { fetch: context.fetch }),
      ...(isSet(env.GITHUB_API_URL) ? { apiUrl: env.GITHUB_API_URL } : {}),
      ...(isSet(env.GITHUB_SERVER_URL)
        ? { webUrl: env.GITHUB_SERVER_URL }
        : {}),
    });
  };
}

/**
 * The GitHub repository of the items: GITHUB_REPOSITORY (`owner/repo`, as GitHub Actions sets
 * it) when present, else the URL of the remote `origin`.
 */
export function githubRepository(
  repoDir: string,
  env: Env,
): { owner: string; repo: string } {
  const named = env.GITHUB_REPOSITORY;
  if (isSet(named)) {
    const match = /^([\w.-]+)\/([\w.-]+)$/.exec(named ?? "");
    if (match?.[1] && match[2]) return { owner: match[1], repo: match[2] };
    throw new StepError("GITHUB_REPOSITORY must have the form owner/repo");
  }
  const parsed = originRepository(repoDir, env);
  if (parsed === null) {
    throw new StepError(
      "the remote origin does not name a GitHub repository; set GITHUB_REPOSITORY=owner/repo",
    );
  }
  return parsed;
}

/**
 * The GitHub repository `remote.origin.url` names, as configured: a `url.<base>.insteadOf`
 * rule changes where git connects, not which repository origin is. Null for another URL.
 */
export function originRepository(
  repoDir: string,
  env: Env,
): { owner: string; repo: string } | null {
  const url =
    gitQuiet(repoDir, ["config", "--get", "remote.origin.url"], env) ?? "";
  const host = isSet(env.GITHUB_SERVER_URL)
    ? new URL(env.GITHUB_SERVER_URL).host
    : "github.com";
  return parseGitHubUrl(url, host);
}

export function defaultHost(
  context: StepContext,
): (loaded: LoadedSetup, repoDir: string) => CodeHost {
  return (_loaded, repoDir) => {
    const { env } = context;
    const parsed = originRepository(repoDir, env);
    // The URL may carry a credential, so it is never part of the message.
    if (parsed === null) {
      throw new StepError(
        "the remote origin does not name a GitHub repository, so winch cannot open its pull request",
      );
    }
    return new GitHubHost({
      ...parsed,
      env,
      ...(context.fetch === undefined ? {} : { fetch: context.fetch }),
      ...(isSet(env.GITHUB_API_URL) ? { apiUrl: env.GITHUB_API_URL } : {}),
      ...(isSet(env.GITHUB_SERVER_URL)
        ? { webUrl: env.GITHUB_SERVER_URL }
        : {}),
    });
  };
}

/** Owner and repository from an HTTPS or SSH remote URL on `host`, or null. */
export function parseGitHubUrl(
  url: string,
  host = "github.com",
): { owner: string; repo: string } | null {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^(?:https?://(?:[^@/]+@)?${escaped}/|ssh://git@${escaped}/|git@${escaped}:)([\\w.-]+)/([\\w.-]+?)(?:\\.git)?/?$`,
  );
  const match = pattern.exec(url.trim());
  return match?.[1] && match[2] ? { owner: match[1], repo: match[2] } : null;
}

function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}
