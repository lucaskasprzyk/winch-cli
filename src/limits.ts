// What `limits` in the setup allow, decided from the execution record alone. A limit left out
// of the setup (null) sets no limit: docs/setup.md, "Schema version 1", says why.

import type { Counters, ExecutionRecord, ReviewLoop } from "./record.ts";
import type { Setup } from "./setup.ts";

export type Limits = Setup["limits"];

/** The `stopped.reason` winch records when the budget refuses a step. */
export const BUDGET_STOP = "budget";

/**
 * Whether a step may start against `limits.budget-usd`: null when it may, else the reason. The
 * known costs are summed and compared; an attempt of unknown cost is not guessed.
 */
export function budgetRefusal(
  counters: Counters,
  limits: Limits,
): string | null {
  const budget = limits.budgetUsd;
  if (budget === null || counters.knownCostUsd < budget) return null;
  const unknown = counters.unknownCostAttempts;
  const without =
    unknown === 0
      ? ""
      : `; ${unknown === 1 ? "1 attempt" : `${unknown} attempts`} of unknown cost ${unknown === 1 ? "is" : "are"} not in it`;
  return `the item's known cost, $${counters.knownCostUsd}, is at or above limits.budget-usd, $${budget}${without}`;
}

/** Whether one more round of the review loop may start: null when it may, else the reason. */
export function roundRefusal(
  record: ExecutionRecord,
  limits: Limits,
  loop: ReviewLoop,
): string | null {
  const used = record.rounds[loop].length;
  if (limits.rounds === null || used < limits.rounds) return null;
  return `the ${loop === "planReview" ? "plan review" : "code review"} loop has used ${used} of limits.rounds, ${limits.rounds}`;
}

/**
 * Whether one more attempt of the fix of a code review round may start: null when it may, else
 * the reason. Counted in the round's `fixAttempts`, as a phase's are in its own (#46).
 */
export function fixRoundRefusal(
  record: ExecutionRecord,
  limits: Limits,
  round: number,
): string | null {
  const used =
    record.rounds.codeReview.find((entry) => entry.round === round)
      ?.fixAttempts ?? 0;
  if (limits.fixAttempts === null || used < limits.fixAttempts) return null;
  return `the fix of code review round ${round} has used ${used} of limits.fix-attempts, ${limits.fixAttempts}`;
}

/** Whether one more fix attempt of the phase may start: null when it may, else the reason. */
export function fixAttemptRefusal(
  record: ExecutionRecord,
  limits: Limits,
  phase: number,
): string | null {
  const used =
    record.phases.find((entry) => entry.phase === phase)?.fixAttempts ?? 0;
  if (limits.fixAttempts === null || used < limits.fixAttempts) return null;
  return `phase ${phase} has used ${used} of limits.fix-attempts, ${limits.fixAttempts}`;
}
