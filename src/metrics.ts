import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The journal is append-only JSON Lines. Every attempt has a start record and, once it
// finishes, an end record; an attempt without an end record is interrupted.

export const DEFAULT_JOURNAL = ".winch-metrics/journal.jsonl";

export type Place = "local" | "ci";
export type CostSource = "reported" | "computed" | "unknown";
export const OUTCOMES = ["completed", "blocked", "failed"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export type AttemptOutcome = Outcome | "interrupted";

/** Token counts of one attempt. A count the agent did not report is null, not 0. */
export interface TokenUsage {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}

/** Prices in US dollars per million tokens. */
export interface TokenRates {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface AttemptStart {
  attemptId: string;
  item: string | null;
  step: string | null;
  phase: string | null;
  commit: string | null;
  /** Version of the step instruction (the skill). */
  skillVersion: string | null;
  setupVersion: string | null;
  profile: string | null;
  model: string | null;
  effort: string | null;
  place: Place | null;
  round: number | null;
  /**
   * ISO 8601 time. When left out, the clock at the moment `recordStart` is called is stored,
   * so a caller that records late must pass the real start.
   */
  startedAt?: string;
}

export type AttemptEnd = {
  attemptId: string;
  /**
   * The item again, so that an end whose start record is missing, or names no item, still
   * counts for its item. The start record's item wins when it names one.
   */
  item: string | null;
  /**
   * ISO 8601 time. When left out, the clock at the moment `recordEnd` is called is stored,
   * so a caller that records late must pass the real end.
   */
  endedAt?: string;
  tokens: TokenUsage | null;
  /** The cost the agent reported, in US dollars. */
  reportedCostUsd?: number | null;
  /** Used only when no cost is reported and the tokens are known. */
  rates?: TokenRates | null;
} & (
  | { outcome: "completed" | "blocked" }
  | { outcome: "failed"; failureCause: string }
);

export interface Attempt {
  attemptId: string;
  item: string | null;
  /** The journal holds an end record but no start record for the attempt. */
  startMissing: boolean;
  step: string | null;
  phase: string | null;
  commit: string | null;
  skillVersion: string | null;
  setupVersion: string | null;
  profile: string | null;
  model: string | null;
  effort: string | null;
  place: Place | null;
  round: number | null;
  startedAt: string | null;
  endedAt: string | null;
  tokens: TokenUsage | null;
  costUsd: number | null;
  costSource: CostSource;
  outcome: AttemptOutcome;
  failureCause: string | null;
}

interface StartRecord {
  v: 1;
  kind: "start";
  attemptId: string;
  item: string | null;
  step: string | null;
  phase: string | null;
  commit: string | null;
  skillVersion: string | null;
  setupVersion: string | null;
  profile: string | null;
  model: string | null;
  effort: string | null;
  place: Place | null;
  round: number | null;
  startedAt: string;
}

interface EndRecord {
  v: 1;
  kind: "end";
  attemptId: string;
  /** Missing in journals written before the end record carried the item. */
  item?: string | null;
  endedAt: string;
  tokens: TokenUsage | null;
  costUsd: number | null;
  costSource: CostSource;
  outcome: Outcome;
  failureCause: string | null;
}

export type JournalRecord = StartRecord | EndRecord;

/**
 * The fields of a record that leave this machine (src/metrics-branch.ts), in the order they are
 * written. A key a later version adds to the local journal is not published until it stands here.
 */
const PUBLISHED: Readonly<Record<JournalRecord["kind"], readonly string[]>> = {
  start: [
    "v",
    "kind",
    "attemptId",
    "item",
    "step",
    "phase",
    "commit",
    "skillVersion",
    "setupVersion",
    "profile",
    "model",
    "effort",
    "place",
    "round",
    "startedAt",
  ],
  end: [
    "v",
    "kind",
    "attemptId",
    "item",
    "endedAt",
    "tokens",
    "costUsd",
    "costSource",
    "outcome",
    "failureCause",
  ],
};
const TOKEN_KINDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/**
 * A second start or end of an attempt that differs from the first, such as an attempt id used
 * twice: dropping it like an identical repeat would lose that attempt's metrics without a word.
 */
export class JournalConflict extends Error {
  override name = "JournalConflict";
}

export function defaultJournalPath(repoRoot: string): string {
  return join(repoRoot, DEFAULT_JOURNAL);
}

/**
 * Appends the start of an attempt. Returns false when the journal already holds the same start
 * (the time is compared only when the caller gives one), and throws `JournalConflict` when it
 * holds another start for the attempt.
 */
export function recordStart(journal: string, start: AttemptStart): boolean {
  requireId(start.attemptId);
  if (start.place !== null && start.place !== "local" && start.place !== "ci") {
    throw new TypeError(`place must be "local", "ci" or null: ${start.place}`);
  }
  if (start.round !== null) requireCount("round", start.round);
  return append(
    journal,
    {
      v: 1,
      kind: "start",
      attemptId: start.attemptId,
      item: start.item,
      step: start.step,
      phase: start.phase,
      commit: start.commit,
      skillVersion: start.skillVersion,
      setupVersion: start.setupVersion,
      profile: start.profile,
      model: start.model,
      effort: start.effort,
      place: start.place,
      round: start.round,
      startedAt: isoTime("startedAt", start.startedAt),
    },
    start.startedAt === undefined ? "startedAt" : null,
  );
}

/**
 * Appends the end of an attempt. Returns false when the journal already holds the same end
 * (the time is compared only when the caller gives one), and throws `JournalConflict` when it
 * holds another end for the attempt. The outcome must be one of OUTCOMES, and a failed attempt
 * must name its cause.
 */
export function recordEnd(journal: string, end: AttemptEnd): boolean {
  requireId(end.attemptId);
  requireOutcome(end);
  if (end.tokens !== null) requireTokens(end.tokens);
  if (end.rates !== undefined && end.rates !== null) requireRates(end.rates);
  const reported = end.reportedCostUsd ?? null;
  if (reported !== null) requireAmount("reportedCostUsd", reported);
  const { costUsd, costSource } = resolveCost(
    reported,
    end.tokens,
    end.rates ?? null,
  );
  return append(
    journal,
    {
      v: 1,
      kind: "end",
      attemptId: end.attemptId,
      item: end.item ?? null,
      endedAt: isoTime("endedAt", end.endedAt),
      tokens: end.tokens,
      costUsd,
      costSource,
      outcome: end.outcome,
      failureCause: end.outcome === "failed" ? end.failureCause.trim() : null,
    },
    end.endedAt === undefined ? "endedAt" : null,
  );
}

/**
 * The cost of the tokens at the given rates, or null when a needed count or rate is missing
 * or the result is not a finite number. Every rate given must be a non-negative number,
 * whatever the counts are.
 */
export function computeCost(
  tokens: TokenUsage,
  rates: TokenRates,
): number | null {
  requireTokens(tokens);
  requireRates(rates);
  const parts: [number | null, number | undefined][] = [
    [tokens.input, rates.input],
    [tokens.output, rates.output],
    [tokens.cacheRead, rates.cacheRead],
    [tokens.cacheWrite, rates.cacheWrite],
  ];
  let total = 0;
  for (const [count, rate] of parts) {
    if (count === null) return null;
    if (count === 0) continue;
    if (rate === undefined) return null;
    total += (count * rate) / 1_000_000;
  }
  return Number.isFinite(total) ? total : null;
}

function resolveCost(
  reported: number | null,
  tokens: TokenUsage | null,
  rates: TokenRates | null,
): { costUsd: number | null; costSource: CostSource } {
  if (reported !== null) return { costUsd: reported, costSource: "reported" };
  if (tokens !== null && rates !== null) {
    const computed = computeCost(tokens, rates);
    if (computed !== null) return { costUsd: computed, costSource: "computed" };
  }
  return { costUsd: null, costSource: "unknown" };
}

/** Reads every attempt in journal order. An attempt with a start and no end is interrupted. */
export function readJournal(journal: string): Attempt[] {
  return attemptsOf(readRecords(journal));
}

/** The records of a journal file, in order; none when there is no file. */
export function readRecords(journal: string): JournalRecord[] {
  return parseRecords(readText(journal));
}

/** The attempts the records tell of, in their order; the first record of each kind wins. */
export function attemptsOf(records: Iterable<JournalRecord>): Attempt[] {
  const starts = new Map<string, StartRecord>();
  const ends = new Map<string, EndRecord>();
  const order: string[] = [];
  for (const record of records) {
    const seen = record.kind === "start" ? starts : ends;
    // Two processes may both pass the duplicate check before either appends; the first record wins.
    if (seen.has(record.attemptId)) continue;
    if (!starts.has(record.attemptId) && !ends.has(record.attemptId)) {
      order.push(record.attemptId);
    }
    if (record.kind === "start") starts.set(record.attemptId, record);
    else ends.set(record.attemptId, record);
  }
  return order.map((id) => toAttempt(id, starts.get(id), ends.get(id)));
}

function toAttempt(
  attemptId: string,
  start: StartRecord | undefined,
  end: EndRecord | undefined,
): Attempt {
  return {
    attemptId,
    item: start?.item ?? end?.item ?? null,
    startMissing: start === undefined,
    step: start?.step ?? null,
    phase: start?.phase ?? null,
    commit: start?.commit ?? null,
    skillVersion: start?.skillVersion ?? null,
    setupVersion: start?.setupVersion ?? null,
    profile: start?.profile ?? null,
    model: start?.model ?? null,
    effort: start?.effort ?? null,
    place: start?.place ?? null,
    round: start?.round ?? null,
    startedAt: start?.startedAt ?? null,
    endedAt: end?.endedAt ?? null,
    tokens: end?.tokens ?? null,
    costUsd: end?.costUsd ?? null,
    costSource: end?.costSource ?? "unknown",
    outcome: end?.outcome ?? "interrupted",
    failureCause: end?.failureCause ?? null,
  };
}

function append(
  journal: string,
  record: JournalRecord,
  clockField: "startedAt" | "endedAt" | null,
): boolean {
  const earlier = parseRecords(readText(journal)).find(
    (r) => r.kind === record.kind && r.attemptId === record.attemptId,
  );
  if (earlier !== undefined) {
    if (sameRecord(earlier, record, clockField)) return false;
    throw new JournalConflict(
      `the journal already holds another ${record.kind} of attempt ${record.attemptId}`,
    );
  }
  mkdirSync(dirname(journal), { recursive: true });
  // A writer that dies mid-line leaves no line break, at any moment up to this write, so the
  // record brings its own: it starts a line whatever comes before it, and the blank line this
  // leaves after a whole one is skipped on reading.
  appendFileSync(journal, `\n${JSON.stringify(record)}\n`);
  return true;
}

/** The record with the fields that leave this machine, and no other. */
export function publishedRecord(record: JournalRecord): JournalRecord {
  const from = record as unknown as Record<string, unknown>;
  const picked = Object.fromEntries(
    PUBLISHED[record.kind].map((key) => [key, from[key] ?? null]),
  );
  if (record.kind === "end" && record.tokens !== null) {
    const { tokens } = record;
    picked.tokens = Object.fromEntries(
      TOKEN_KINDS.map((key) => [key, tokens[key] ?? null]),
    );
  }
  return picked as unknown as JournalRecord;
}

/**
 * A line of a journal other writers can reach, read strictly: null when a field is missing or of
 * a wrong type, or the version is another one, so that nothing is counted from it.
 */
export function strictRecord(line: string): JournalRecord | null {
  const record = parseRecord(line);
  if (record === null || record.attemptId === "") return null;
  const text = (value: unknown) => value === null || typeof value === "string";
  const count = (value: unknown) =>
    value === null || (Number.isSafeInteger(value) && (value as number) >= 0);
  const time = (value: unknown) =>
    typeof value === "string" && !Number.isNaN(Date.parse(value));
  // Missing in an end written before it carried the item.
  if (!text(record.item ?? null)) return null;
  const good =
    record.kind === "start"
      ? [
          record.step,
          record.phase,
          record.commit,
          record.skillVersion,
          record.setupVersion,
          record.profile,
          record.model,
          record.effort,
        ].every(text) &&
        [null, "local", "ci"].includes(record.place) &&
        count(record.round) &&
        time(record.startedAt)
      : time(record.endedAt) &&
        (record.tokens === null ||
          (typeof record.tokens === "object" &&
            TOKEN_KINDS.every((key) => count(record.tokens?.[key])))) &&
        (record.costUsd === null ||
          (Number.isFinite(record.costUsd) && record.costUsd >= 0)) &&
        ["reported", "computed", "unknown"].includes(record.costSource) &&
        OUTCOMES.includes(record.outcome) &&
        text(record.failureCause);
  return good ? record : null;
}

/** The same record, apart from a time the clock chose, which a repeat cannot reproduce. */
export function sameRecord(
  earlier: JournalRecord,
  record: JournalRecord,
  clockField: "startedAt" | "endedAt" | null = null,
): boolean {
  const fields = Object.keys(record).filter((key) => key !== clockField);
  // A field an older journal line lacks reads as null, as it does for the reader; keys inside
  // a value (the token counts) are compared whatever their order.
  const values = (r: JournalRecord) =>
    JSON.stringify(
      fields.map(
        (key) => (r as unknown as Record<string, unknown>)[key] ?? null,
      ),
      (_key, value: unknown) =>
        typeof value === "object" && value !== null && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
            )
          : value,
    );
  return values(earlier) === values(record);
}

function readText(journal: string): string {
  return existsSync(journal) ? readFileSync(journal, "utf8") : "";
}

function parseRecords(text: string): JournalRecord[] {
  const records: JournalRecord[] = [];
  for (const line of text.split("\n")) {
    const record = parseRecord(line);
    if (record !== null) records.push(record);
  }
  return records;
}

// A line cut short by a crash is not a record; skipping it keeps the rest of the journal readable.
function parseRecord(line: string): JournalRecord | null {
  if (line.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Partial<JournalRecord>;
  if (record.v !== 1 || typeof record.attemptId !== "string") return null;
  if (record.kind !== "start" && record.kind !== "end") return null;
  return record as JournalRecord;
}

function requireId(attemptId: string): void {
  if (typeof attemptId !== "string" || attemptId === "") {
    throw new TypeError("attemptId must be a non-empty string");
  }
}

function requireCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer: ${value}`);
  }
}

function requireAmount(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(
      `${name} must be a non-negative finite number: ${value}`,
    );
  }
}

function requireRates(rates: TokenRates): void {
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const rate: unknown = rates[key];
    // A rate left out is unknown; a cost that needs it is not computed.
    if (rate === undefined) continue;
    if (typeof rate !== "number") {
      throw new TypeError(`rates.${key} must be a number: ${String(rate)}`);
    }
    requireAmount(`rates.${key}`, rate);
  }
}

function requireTokens(tokens: TokenUsage): void {
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const count = tokens[key];
    if (count !== null) requireCount(`tokens.${key}`, count);
  }
}

function requireOutcome(end: AttemptEnd): void {
  const outcome: unknown = end.outcome;
  if (!OUTCOMES.includes(outcome as Outcome)) {
    throw new TypeError(
      `outcome must be one of ${OUTCOMES.join(", ")}: ${String(outcome)}`,
    );
  }
  if (end.outcome !== "failed") return;
  const cause: unknown = end.failureCause;
  if (typeof cause !== "string" || cause.trim() === "") {
    throw new TypeError("a failed attempt needs a non-empty failureCause");
  }
}

function isoTime(name: string, value: string | undefined): string {
  const date = value === undefined ? new Date() : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`${name} must be an ISO 8601 time: ${value}`);
  }
  return date.toISOString();
}
