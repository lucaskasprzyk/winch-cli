import type { CommentContent, Table } from "./content/model.ts";
import type { Attempt, CostSource, TokenUsage } from "./metrics.ts";

export interface AttemptRow extends Attempt {
  /** Null when the attempt has no start or no end. */
  durationMs: number | null;
}

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Some attempt lacks a token count of some kind; the sums cover the known ones. */
  incomplete: boolean;
}

export interface ItemSummary {
  item: string;
  attempts: AttemptRow[];
  interrupted: number;
  /** Attempts whose end is in the journal but whose start is not. */
  startMissing: number;
  /** Sum of the attempts' durations; attempts without a duration are left out. */
  durationMs: number;
  durationIncomplete: boolean;
  /** Sum of the known costs; null when no attempt has a known cost. */
  costUsd: number | null;
  costIncludesComputed: boolean;
  /** Number of attempts whose cost is unknown and therefore not in the sum. */
  costUnknownAttempts: number;
  tokens: TokenTotals;
  /** The highest round number recorded; null when no attempt has one. */
  rounds: number | null;
}

/**
 * Summarises the attempts of one item, in the order given. An attempt whose start record is
 * missing counts when its end record names the item.
 */
export function summarizeItem(
  attempts: readonly Attempt[],
  item: string,
): ItemSummary {
  const rows = attempts
    .filter((a) => a.item === item)
    .map((a) => ({ ...a, durationMs: duration(a) }));
  const tokens: TokenTotals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    incomplete: false,
  };
  let durationMs = 0;
  let costUsd: number | null = null;
  let rounds: number | null = null;
  for (const row of rows) {
    if (row.durationMs !== null) durationMs += row.durationMs;
    if (row.costUsd !== null) costUsd = (costUsd ?? 0) + row.costUsd;
    if (row.round !== null) rounds = Math.max(rounds ?? 0, row.round);
    addTokens(tokens, row.tokens);
  }
  return {
    item,
    attempts: rows,
    interrupted: rows.filter((r) => r.outcome === "interrupted").length,
    startMissing: rows.filter((r) => r.startMissing).length,
    durationMs,
    durationIncomplete: rows.some((r) => r.durationMs === null),
    costUsd,
    costIncludesComputed: rows.some((r) => r.costSource === "computed"),
    costUnknownAttempts: rows.filter((r) => r.costSource === "unknown").length,
    tokens,
    rounds,
  };
}

function duration(attempt: Attempt): number | null {
  if (attempt.startedAt === null || attempt.endedAt === null) return null;
  const ms = Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function addTokens(totals: TokenTotals, usage: TokenUsage | null): void {
  if (usage === null) {
    totals.incomplete = true;
    return;
  }
  if (usage.input === null) totals.incomplete = true;
  else totals.input += usage.input;
  if (usage.output === null) totals.incomplete = true;
  else totals.output += usage.output;
  if (usage.cacheRead === null) totals.incomplete = true;
  else totals.cacheRead += usage.cacheRead;
  if (usage.cacheWrite === null) totals.incomplete = true;
  else totals.cacheWrite += usage.cacheWrite;
}

const COLUMNS = [
  "Attempt",
  "Step",
  "Phase",
  "Round",
  "Profile",
  "Model",
  "Effort",
  "Place",
  "Started (UTC)",
  "Time",
  "Tokens in / out / cache read / cache write",
  "Cost",
  "Outcome",
];

/** What an attempt without an end is called where it may still run in another job. */
export const OPEN_ATTEMPT = "without an end record";

/**
 * The summary as comment content: the totals first, then the attempts in a collapsed table.
 * `open` is what an attempt without an end is called.
 */
export function summaryContent(
  summary: ItemSummary,
  open: "interrupted" | typeof OPEN_ATTEMPT = "interrupted",
): CommentContent {
  const count = summary.attempts.length;
  return {
    title: `Metrics for ${summary.item}`,
    fields: [
      { name: "Attempts", value: renderAttempts(summary, open) },
      { name: "Time", value: renderTotalTime(summary) },
      { name: "Cost", value: renderTotalCost(summary) },
      { name: "Tokens", value: renderTotalTokens(summary.tokens) },
      { name: "Rounds", value: String(summary.rounds ?? "unknown") },
    ],
    sections: [
      {
        heading: plural(count, "attempt"),
        lines: [],
        collapsed: true,
        table: {
          columns: COLUMNS,
          rows: summary.attempts.map((row) => renderRow(row, open)),
        },
      },
    ],
  };
}

/** How many attempts, and how many of them have no end or no start. */
export function renderAttempts(summary: ItemSummary, open: string): string {
  const notes = [String(summary.attempts.length)];
  if (summary.interrupted > 0) notes.push(`${summary.interrupted} ${open}`);
  if (summary.startMissing > 0) {
    notes.push(`${summary.startMissing} with the start record missing`);
  }
  return notes.join(", ");
}

/** The attempts and the cost of each step, in the order the steps first ran. */
export function stepTable(summary: ItemSummary): Table {
  const steps = new Map<string, Attempt[]>();
  for (const row of summary.attempts) {
    // Only the start names the step.
    const step =
      row.step ?? (row.startMissing ? "unknown: start record missing" : "—");
    steps.set(step, [...(steps.get(step) ?? []), row]);
  }
  return {
    columns: ["Step", "Attempts", "Cost"],
    rows: [...steps].map(([step, attempts]) => {
      const of = summarizeItem(attempts, summary.item);
      return [step, String(attempts.length), renderTotalCost(of)];
    }),
  };
}

function renderRow(row: AttemptRow, open: string): string[] {
  const cells = [
    row.attemptId,
    row.step,
    row.phase,
    row.round === null ? null : String(row.round),
    row.profile,
    row.model,
    row.effort,
    row.place,
    row.startMissing
      ? "start record missing"
      : row.startedAt === null
        ? null
        : renderTime(row.startedAt),
    row.durationMs === null ? "unknown" : renderDuration(row.durationMs),
    renderTokens(row.tokens),
    renderCost(row.costUsd, row.costSource),
    row.outcome === "failed"
      ? `failed: ${row.failureCause}`
      : row.outcome === "interrupted"
        ? open
        : row.outcome,
  ];
  return cells.map((cell) => cell ?? "—");
}

function renderTotalTime(summary: ItemSummary): string {
  const missing = summary.attempts.filter((r) => r.durationMs === null).length;
  const time = renderDuration(summary.durationMs);
  return missing === 0
    ? time
    : `${time}, without ${plural(missing, "attempt")} of unknown duration`;
}

export function renderTotalCost(summary: ItemSummary): string {
  return renderCostTotal(
    summary.costUsd,
    summary.costUnknownAttempts,
    summary.costIncludesComputed,
  );
}

/** A total cost: null when no cost is known, with the attempts of unknown cost named. */
export function renderCostTotal(
  costUsd: number | null,
  unknown: number,
  computed: boolean,
): string {
  if (costUsd === null) return "unknown";
  const notes: string[] = [];
  if (computed) notes.push("partly computed from tokens");
  if (unknown > 0) {
    notes.push(`without ${plural(unknown, "attempt")} of unknown cost`);
  }
  const cost = renderUsd(costUsd);
  return notes.length === 0 ? cost : `${cost}, ${notes.join(", ")}`;
}

function renderTotalTokens(tokens: TokenTotals): string {
  const text = `${renderInt(tokens.input)} in, ${renderInt(tokens.output)} out, ${renderInt(tokens.cacheRead)} cache read, ${renderInt(tokens.cacheWrite)} cache write`;
  return tokens.incomplete ? `${text}, some counts unknown` : text;
}

function renderTokens(tokens: TokenUsage | null): string {
  if (tokens === null) return "unknown";
  return [tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite]
    .map((n) => (n === null ? "unknown" : renderInt(n)))
    .join(" / ");
}

function renderCost(costUsd: number | null, source: CostSource): string {
  if (costUsd === null) return "unknown";
  return source === "computed"
    ? `${renderUsd(costUsd)} (computed)`
    : renderUsd(costUsd);
}

function renderUsd(amount: number): string {
  if (amount > 0 && amount < 0.005) return "< $0.01";
  return `$${amount.toFixed(2)}`;
}

function renderInt(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function renderDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${m}m ${pad(s)}s`;
  return `${s}s`;
}

function renderTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
