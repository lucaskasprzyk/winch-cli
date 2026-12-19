// The one place where the item's execution record, which travels with the branch, and its attempts
// in the journal are put together. Outside CI the totals are the record's and the rows this
// machine's. On CI all of it comes from the journal, collected on a branch (#71), and the record's
// numbers stand beside it when they differ: neither counts every attempt. A local attempt is only
// in the record, and on CI a count no commit carries is gone with its job.

import type { CommentContent, Field } from "./content/model.ts";
import type { Attempt } from "./metrics.ts";
import {
  type ItemSummary,
  OPEN_ATTEMPT,
  plural,
  renderAttempts,
  renderCostTotal,
  renderTotalCost,
  stepTable,
  summarizeItem,
  summaryContent,
} from "./metrics-report.ts";
import type { Counters } from "./record.ts";

/** The attempts a comment or the job summary is written from. */
export interface ItemJournal {
  attempts: readonly Attempt[];
  /** Of the journal collected on CI; null for the journal of this machine alone. */
  collected: {
    /** Lines on the branch that are no record this winch reads, of any item. */
    unreadable: number;
    /** Records of the item's attempts in this clone that the branch does not hold. */
    missing: number;
    /** False when the branch is not there although this clone holds records for it. */
    whole: boolean;
  } | null;
}

/** The metrics comment on the pull request. */
export function metricsContent(
  item: string,
  counters: Counters,
  { attempts, collected }: ItemJournal,
): CommentContent {
  if (collected === null) {
    return metricsCommentContent(item, counters, attempts);
  }
  const summary = summarizeItem(attempts, item);
  const content = summaryContent(summary, OPEN_ATTEMPT);
  return {
    ...content,
    fields: [...content.fields, ...besides(summary, counters, collected)],
  };
}

/**
 * The summary of a job on CI. `counters` is null when the record could not be read. Without the
 * collected journal it counts this clone's attempts only, and says so before any number.
 */
export function jobSummaryContent(
  item: string,
  counters: Counters | null,
  { attempts, collected }: ItemJournal,
): CommentContent {
  const summary = summarizeItem(attempts, item);
  const fields: Field[] = [
    { name: "Attempts", value: renderAttempts(summary, OPEN_ATTEMPT) },
    {
      name: "Cost",
      value: summary.attempts.length === 0 ? "none" : renderTotalCost(summary),
    },
  ];
  const partial = collected === null || !collected.whole;
  return {
    title: partial
      ? `Metrics for ${item}: this job only`
      : `Metrics for ${item}`,
    fields: [
      ...(partial
        ? [
            {
              name: "Not the item's totals",
              value:
                "The numbers count only the attempts this job made: the journal of the item's other jobs was not read.",
            },
          ]
        : []),
      ...fields,
      ...besides(summary, counters, collected),
    ],
    sections:
      summary.attempts.length === 0
        ? []
        : [{ heading: "By step", lines: [], table: stepTable(summary) }],
  };
}

/** What the numbers of the journal do not say: the record's own, and lines left out. */
function besides(
  summary: ItemSummary,
  counters: Counters | null,
  collected: ItemJournal["collected"],
): Field[] {
  const fields: Field[] = [];
  const unreadable = collected?.unreadable ?? 0;
  const missing = collected?.missing ?? 0;
  if (missing > 0) {
    fields.push({
      name: "Not on the branch",
      value: `${plural(missing, "record")} of this job did not reach winch-metrics; other jobs' records may be missing too.`,
    });
  }
  const ended = summary.attempts.filter(
    (attempt) => attempt.outcome !== "interrupted",
  );
  const unknown = ended.filter((attempt) => attempt.costUsd === null).length;
  if (counters === null) {
    fields.push({
      name: "Item's record",
      value:
        "The execution record could not be read, so the numbers here are not compared with it.",
    });
  } else if (
    ended.length !== counters.attempts ||
    unknown !== counters.unknownCostAttempts ||
    // The record rounds its sum, so equal amounts may differ in the last digits.
    Math.abs((summary.costUsd ?? 0) - counters.knownCostUsd) > 1e-6
  ) {
    const cost = renderCostTotal(
      counters.attempts === counters.unknownCostAttempts
        ? null
        : counters.knownCostUsd,
      counters.unknownCostAttempts,
      false,
    );
    fields.push({
      name: "Item's record",
      value: `The execution record counts ${plural(counters.attempts, "ended attempt")} and the cost ${cost}; the numbers here count the ${ended.length} ended in the journal. An attempt made outside CI is only in the record; one whose count was not committed before its job ended is only in the journal.`,
    });
  }
  if (unreadable > 0) {
    fields.push({
      name: "Not read",
      value: `${plural(unreadable, "line")} of the journal could not be read and ${unreadable === 1 ? "is" : "are"} not counted.`,
    });
  }
  return fields;
}

export function metricsCommentContent(
  item: string,
  counters: Counters,
  journal: readonly Attempt[],
): CommentContent {
  const summary = summarizeItem(journal, item);
  const content = summaryContent(summary);
  const ended = summary.attempts.filter(
    (attempt) => attempt.outcome !== "interrupted",
  ).length;
  const attempts =
    summary.interrupted > 0
      ? `${counters.attempts}, and ${summary.interrupted} interrupted on this machine`
      : String(counters.attempts);
  const cost = renderCostTotal(
    counters.attempts === counters.unknownCostAttempts
      ? null
      : counters.knownCostUsd,
    counters.unknownCostAttempts,
    false,
  );
  const fields = content.fields.flatMap((field) => {
    if (field.name === "Attempts") {
      const shown = [{ name: "Attempts", value: attempts }];
      if (ended < counters.attempts) {
        shown.push({
          name: "Recorded here",
          value: `The table and the time, token and round totals show only the ${ended} of ${plural(counters.attempts, "attempt")} recorded on this machine.`,
        });
      }
      return shown;
    }
    if (field.name === "Cost") return [{ name: "Cost", value: cost }];
    return [field];
  });
  return { ...content, fields };
}
