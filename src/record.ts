// The execution record: the file in the item folder that holds what winch must find again on
// another machine. Only winch writes it; it travels with the item's branch, while the metrics
// journal stays on the machine that ran the attempt.

export const RECORD_FILE = "execution-record.json";
export const RECORD_FORMAT = "winch-execution-record";
/** The version winch writes. */
export const RECORD_VERSION = 4;
/**
 * The versions winch reads; an older record is read as version 4 with the keys it lacks empty
 * (version 2 added the rounds, the admission, the phases and the stop; version 3 the advisory
 * comments of the code review; version 4 the attempt counts and the human check of the phases).
 */
export const READ_VERSIONS: readonly number[] = [1, 2, 3, 4];

const KEYS_V1 = [
  "format",
  "version",
  "item",
  "pullRequest",
  "stateComment",
  "counters",
  "publishing",
];
const KEYS_V2 = [...KEYS_V1, "rounds", "admission", "phases", "stopped"];
const KEYS_V4 = [...KEYS_V2, "attempts"];

/** The item's own count of ended attempts; it does not depend on any machine's journal. */
export interface Counters {
  attempts: number;
  /** Sum of the known costs in US dollars. */
  knownCostUsd: number;
  unknownCostAttempts: number;
}

export interface RecordedPullRequest {
  id: string;
  url: string;
  /** The comment on the pull request that winch keeps the metrics summary in. */
  metricsComment: string | null;
  /** The "pull request opened" event comment on the item. */
  openedEvent: string | null;
  /** The advisory comment of each code review round on the pull request, by round (#45). */
  reviewComments: ReviewComment[];
}

/** One round's advisory comment: a repeated review of the round overwrites it. */
export interface ReviewComment {
  round: number;
  id: string;
}

/**
 * A completed attempt whose artifact is committed but whose push has not been confirmed. The artifact named here with this content is not stale for the next attempt.
 */
export interface PendingPublishing {
  attempt: string;
  step: string;
  /** Relative to the item folder. */
  artifact: string;
  /** SHA-256 of the artifact's bytes, hex. */
  sha256: string;
}

/** The two review loops; each counts its rounds on its own. */
export type ReviewLoop = "planReview" | "codeReview";

/** One round of a review loop: one review plus the fix that answers it. */
export interface ReviewRound {
  /** 1 for the loop's first round, counting up without a gap. */
  round: number;
  /**
   * Attempts of the round's fix step that followed a failed one the step lists as the agent's to
   * repair (red checks, a missing or refused answer, `review.md` left as it was).
   */
  fixAttempts: number;
}

/** The rounds started so far in each loop; how many there are is the list's length. */
export type Rounds = Record<ReviewLoop, ReviewRound[]>;

export const ADMISSION_WAYS = ["review", "unreviewed"] as const;

/** The admission of one version of the plan. */
export interface Admission {
  /** SHA-256 of the admitted `plan.md`, hex. */
  planSha256: string;
  way: (typeof ADMISSION_WAYS)[number];
  /** The plan review round that admitted it; 0 when no round preceded the admission. */
  round: number;
}

/** One phase that is done, or the one under way (its `commit` still null). */
export interface PhaseRecord {
  /** 1 for the first phase, counting up without a gap. */
  phase: number;
  /** The commit that finished the phase; null while it is under way. */
  commit: string | null;
  /** Attempts of the phase that followed one whose checks were red. */
  fixAttempts: number;
  /** The check `check: human` of the phase: null when it has none, `"due"` until a stop asks. */
  humanCheck: HumanCheck;
}

/** The stations whose failed attempts are counted in the record's `attempts`. */
export const ATTEMPT_STATIONS = ["plan", "plan-review", "review"] as const;

/** The failed attempts of one station at one place of the run, so a resume keeps the count. */
export interface AttemptCount {
  station: (typeof ATTEMPT_STATIONS)[number];
  phase: number | null;
  round: number | null;
  back: number | null;
  /** The attempts that followed a failed one; at least 1. */
  again: number;
}

/** Whether a person's check of a phase is not asked for (null), still due, or asked. */
export type HumanCheck = "due" | "asked" | null;

const HUMAN_CHECKS: readonly unknown[] = [null, "due", "asked"];

/** Why the run stopped. */
export interface Stop {
  /** A code such as `budget`; later stops add their own codes. */
  reason: string;
  step: string;
  /** The round of the step's review loop; null when the step is in none. */
  round: number | null;
}

export interface ExecutionRecord {
  item: string;
  pullRequest: RecordedPullRequest | null;
  stateComment: string | null;
  counters: Counters;
  publishing: PendingPublishing | null;
  rounds: Rounds;
  admission: Admission | null;
  phases: PhaseRecord[];
  stopped: Stop | null;
  attempts: AttemptCount[];
}

export class RecordError extends Error {
  override name = "RecordError";
}

/** A record of a version this winch does not read: maybe a newer winch's, never guessed. */
export class RecordVersionError extends RecordError {
  override name = "RecordVersionError";
}

export function emptyRecord(item: string): ExecutionRecord {
  return {
    item,
    pullRequest: null,
    stateComment: null,
    counters: { attempts: 0, knownCostUsd: 0, unknownCostAttempts: 0 },
    publishing: null,
    rounds: { planReview: [], codeReview: [] },
    admission: null,
    phases: [],
    stopped: null,
    attempts: [],
  };
}

/** The counters with one more ended attempt of the given cost (null: unknown). */
export function countAttempt(
  counters: Counters,
  costUsd: number | null,
): Counters {
  return {
    attempts: counters.attempts + 1,
    // Rounded so that sums of reported amounts do not grow binary noise in the file.
    knownCostUsd:
      costUsd === null
        ? counters.knownCostUsd
        : Math.round((counters.knownCostUsd + costUsd) * 1e10) / 1e10,
    unknownCostAttempts:
      counters.unknownCostAttempts + (costUsd === null ? 1 : 0),
  };
}

export function serializeRecord(record: ExecutionRecord): string {
  const {
    item,
    pullRequest,
    stateComment,
    counters,
    publishing,
    rounds,
    admission,
    phases,
    stopped,
    attempts,
  } = record;
  return `${JSON.stringify(
    {
      format: RECORD_FORMAT,
      version: RECORD_VERSION,
      item,
      pullRequest:
        pullRequest === null
          ? null
          : {
              id: pullRequest.id,
              url: pullRequest.url,
              metricsComment: pullRequest.metricsComment,
              openedEvent: pullRequest.openedEvent,
              reviewComments: pullRequest.reviewComments.map(
                ({ round, id }) => ({ round, id }),
              ),
            },
      stateComment,
      counters,
      publishing,
      rounds: {
        planReview: rounds.planReview.map(roundOut),
        codeReview: rounds.codeReview.map(roundOut),
      },
      admission:
        admission === null
          ? null
          : {
              planSha256: admission.planSha256,
              way: admission.way,
              round: admission.round,
            },
      phases: phases.map(({ phase, commit, fixAttempts, humanCheck }) => ({
        phase,
        commit,
        fixAttempts,
        humanCheck,
      })),
      stopped:
        stopped === null
          ? null
          : {
              reason: stopped.reason,
              step: stopped.step,
              round: stopped.round,
            },
      attempts: attempts.map(({ station, phase, round, back, again }) => ({
        station,
        phase,
        round,
        back,
        again,
      })),
    },
    null,
    2,
  )}\n`;
}

function roundOut({ round, fixAttempts }: ReviewRound): ReviewRound {
  return { round, fixAttempts };
}

/**
 * Parses and validates a record of version 1, 2, 3 or 4; anything unexpected is a RecordError that
 * says what. The version decides which keys must be there, and an older record comes back as
 * version 4 with the keys it lacks empty.
 */
export function parseRecord(text: string): ExecutionRecord {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new RecordError(`it is not JSON: ${(error as Error).message}`);
  }
  const top = object(data, "the record");
  if (top.format !== RECORD_FORMAT) {
    throw new RecordError(`its format is not "${RECORD_FORMAT}"`);
  }
  if (!READ_VERSIONS.includes(top.version as number)) {
    throw new RecordVersionError(
      `it has version ${JSON.stringify(top.version)}; this winch reads versions ${READ_VERSIONS.slice(0, -1).join(", ")} and ${READ_VERSIONS.at(-1)}`,
    );
  }
  const v2 = top.version !== 1;
  const v3 = (top.version as number) >= 3;
  const v4 = top.version === 4;
  keys(top, "the record", v4 ? KEYS_V4 : v2 ? KEYS_V2 : KEYS_V1);
  const counters = object(top.counters, "counters");
  keys(counters, "counters", [
    "attempts",
    "knownCostUsd",
    "unknownCostAttempts",
  ]);
  const attempts = count(counters.attempts, "counters.attempts");
  const unknown = count(
    counters.unknownCostAttempts,
    "counters.unknownCostAttempts",
  );
  if (unknown > attempts) {
    throw new RecordError(
      "counters.unknownCostAttempts is larger than counters.attempts",
    );
  }
  const known = counters.knownCostUsd;
  if (typeof known !== "number" || !Number.isFinite(known) || known < 0) {
    throw new RecordError(
      "counters.knownCostUsd must be a non-negative number",
    );
  }
  const item = nonEmpty(top.item, "item");
  const record: ExecutionRecord = {
    ...emptyRecord(item),
    pullRequest:
      top.pullRequest === null ? null : pullRequest(top.pullRequest, v3),
    stateComment: idOrNull(top.stateComment, "stateComment"),
    counters: {
      attempts,
      knownCostUsd: known,
      unknownCostAttempts: unknown,
    },
    publishing: top.publishing === null ? null : pending(top.publishing),
  };
  if (!v2) return record;
  record.rounds = rounds(top.rounds);
  record.admission =
    top.admission === null ? null : admission(top.admission, record.rounds);
  record.phases = phases(top.phases, v4);
  record.stopped = top.stopped === null ? null : stop(top.stopped);
  if (v4) record.attempts = attemptCounts(top.attempts);
  return record;
}

function rounds(value: unknown): Rounds {
  const r = object(value, "rounds");
  keys(r, "rounds", ["planReview", "codeReview"]);
  return {
    planReview: loopRounds(r.planReview, "rounds.planReview"),
    codeReview: loopRounds(r.codeReview, "rounds.codeReview"),
  };
}

function loopRounds(value: unknown, name: string): ReviewRound[] {
  if (!Array.isArray(value)) throw new RecordError(`${name} must be a list`);
  return value.map((entry, index) => {
    const at = `${name}[${index}]`;
    const r = object(entry, at);
    keys(r, at, ["round", "fixAttempts"]);
    if (count(r.round, `${at}.round`) !== index + 1) {
      throw new RecordError(`${at}.round must be ${index + 1}`);
    }
    return {
      round: index + 1,
      fixAttempts: count(r.fixAttempts, `${at}.fixAttempts`),
    };
  });
}

function admission(value: unknown, counted: Rounds): Admission {
  const a = object(value, "admission");
  keys(a, "admission", ["planSha256", "way", "round"]);
  const planSha256 = nonEmpty(a.planSha256, "admission.planSha256");
  if (!/^[0-9a-f]{64}$/.test(planSha256)) {
    throw new RecordError("admission.planSha256 is not a SHA-256 in hex");
  }
  const way = a.way;
  if (!ADMISSION_WAYS.includes(way as Admission["way"])) {
    throw new RecordError(
      `admission.way must be ${ADMISSION_WAYS.map((w) => `"${w}"`).join(" or ")}`,
    );
  }
  const round = count(a.round, "admission.round");
  if (way === "review" && round === 0) {
    throw new RecordError(
      'admission.round must be at least 1 when admission.way is "review"',
    );
  }
  if (round > counted.planReview.length) {
    throw new RecordError(
      "admission.round is larger than the rounds in rounds.planReview",
    );
  }
  return { planSha256, way: way as Admission["way"], round };
}

function phases(value: unknown, v4: boolean): PhaseRecord[] {
  if (!Array.isArray(value)) throw new RecordError("phases must be a list");
  const list = value.map((entry, index) => {
    const name = `phases[${index}]`;
    const p = object(entry, name);
    keys(p, name, [
      "phase",
      "commit",
      "fixAttempts",
      ...(v4 ? ["humanCheck"] : []),
    ]);
    // Numbered like rounds: from 1 without a gap, so the list says which phases are done.
    if (count(p.phase, `${name}.phase`) !== index + 1) {
      throw new RecordError(`${name}.phase must be ${index + 1}`);
    }
    const commit = idOrNull(p.commit, `${name}.commit`);
    if (commit !== null && !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw new RecordError(`${name}.commit is not a full commit hash`);
    }
    // An older record's finished phase was already gone on from: its person's check is asked.
    let humanCheck: HumanCheck = commit === null ? null : "asked";
    if (v4) {
      if (!HUMAN_CHECKS.includes(p.humanCheck)) {
        throw new RecordError(
          `${name}.humanCheck must be null, "due" or "asked"`,
        );
      }
      humanCheck = p.humanCheck as HumanCheck;
    }
    return {
      phase: index + 1,
      commit,
      fixAttempts: count(p.fixAttempts, `${name}.fixAttempts`),
      humanCheck,
    };
  });
  list.forEach((entry, index) => {
    if (entry.commit === null && index !== list.length - 1) {
      throw new RecordError(
        `phases[${index}] has no commit, but only the last phase can be under way`,
      );
    }
  });
  return list;
}

function attemptCounts(value: unknown): AttemptCount[] {
  if (!Array.isArray(value)) throw new RecordError("attempts must be a list");
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const at = `attempts[${index}]`;
    const a = object(entry, at);
    keys(a, at, ["station", "phase", "round", "back", "again"]);
    if (!ATTEMPT_STATIONS.includes(a.station as AttemptCount["station"])) {
      throw new RecordError(
        `${at}.station must be ${ATTEMPT_STATIONS.map((s) => `"${s}"`).join(", ")}`,
      );
    }
    const place = (field: string): number | null => {
      const v = a[field];
      if (v === null) return null;
      const n = count(v, `${at}.${field}`);
      if (n === 0) {
        throw new RecordError(`${at}.${field} must be null or at least 1`);
      }
      return n;
    };
    const result: AttemptCount = {
      station: a.station as AttemptCount["station"],
      phase: place("phase"),
      round: place("round"),
      back: place("back"),
      again: count(a.again, `${at}.again`),
    };
    if (result.again === 0) {
      throw new RecordError(`${at}.again must be at least 1`);
    }
    const id = JSON.stringify([
      result.station,
      result.phase,
      result.round,
      result.back,
    ]);
    if (seen.has(id)) {
      throw new RecordError(`${at} repeats an earlier entry of attempts`);
    }
    seen.add(id);
    return result;
  });
}

function stop(value: unknown): Stop {
  const s = object(value, "stopped");
  keys(s, "stopped", ["reason", "step", "round"]);
  const reason = nonEmpty(s.reason, "stopped.reason");
  if (!/^[a-z][a-z0-9-]*$/.test(reason)) {
    throw new RecordError(
      "stopped.reason must be a code: a lower-case letter, then lower-case letters, digits and hyphens",
    );
  }
  const round = s.round === null ? null : count(s.round, "stopped.round");
  if (round === 0) {
    throw new RecordError("stopped.round must be null or at least 1");
  }
  return { reason, step: nonEmpty(s.step, "stopped.step"), round };
}

function pullRequest(value: unknown, v3: boolean): RecordedPullRequest {
  const pr = object(value, "pullRequest");
  keys(pr, "pullRequest", [
    "id",
    "url",
    "metricsComment",
    "openedEvent",
    ...(v3 ? ["reviewComments"] : []),
  ]);
  return {
    id: nonEmpty(pr.id, "pullRequest.id"),
    url: nonEmpty(pr.url, "pullRequest.url"),
    metricsComment: idOrNull(pr.metricsComment, "pullRequest.metricsComment"),
    openedEvent: idOrNull(pr.openedEvent, "pullRequest.openedEvent"),
    reviewComments: v3 ? reviewComments(pr.reviewComments) : [],
  };
}

function reviewComments(value: unknown): ReviewComment[] {
  const name = "pullRequest.reviewComments";
  if (!Array.isArray(value)) throw new RecordError(`${name} must be a list`);
  let last = 0;
  return value.map((entry, index) => {
    const at = `${name}[${index}]`;
    const c = object(entry, at);
    keys(c, at, ["round", "id"]);
    const round = count(c.round, `${at}.round`);
    // One comment per round, in the order of the rounds, so a round never names two.
    if (round <= last) {
      throw new RecordError(
        `${at}.round must be larger than the round before it, ${last}`,
      );
    }
    last = round;
    return { round, id: nonEmpty(c.id, `${at}.id`) };
  });
}

function pending(value: unknown): PendingPublishing {
  const p = object(value, "publishing");
  keys(p, "publishing", ["attempt", "step", "artifact", "sha256"]);
  const sha256 = nonEmpty(p.sha256, "publishing.sha256");
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new RecordError("publishing.sha256 is not a SHA-256 in hex");
  }
  return {
    attempt: nonEmpty(p.attempt, "publishing.attempt"),
    step: nonEmpty(p.step, "publishing.step"),
    artifact: nonEmpty(p.artifact, "publishing.artifact"),
    sha256,
  };
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RecordError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function keys(
  value: Record<string, unknown>,
  name: string,
  expected: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!expected.includes(key)) {
      throw new RecordError(`unknown key "${key}" in ${name}`);
    }
  }
  for (const key of expected) {
    if (!Object.hasOwn(value, key)) {
      throw new RecordError(`${name} has no "${key}"`);
    }
  }
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "") {
    throw new RecordError(`${name} must be a non-empty string`);
  }
  return value;
}

function idOrNull(value: unknown, name: string): string | null {
  return value === null ? null : nonEmpty(value, name);
}

function count(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new RecordError(`${name} must be a non-negative integer`);
  }
  return value as number;
}
