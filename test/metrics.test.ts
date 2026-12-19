import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { renderMarkdown } from "../src/content/markdown.ts";
import {
  type AttemptEnd,
  type AttemptStart,
  computeCost,
  DEFAULT_JOURNAL,
  defaultJournalPath,
  JournalConflict,
  readJournal,
  recordEnd,
  recordStart,
} from "../src/metrics.ts";
import { summarizeItem, summaryContent } from "../src/metrics-report.ts";

function renderSummaryMarkdown(summary: ReturnType<typeof summarizeItem>) {
  return renderMarkdown(summaryContent(summary));
}

const root = mkdtempSync(join(tmpdir(), "winch-metrics-"));
after(() => rmSync(root, { recursive: true, force: true }));

let journals = 0;
function freshJournal(): string {
  journals += 1;
  return join(root, String(journals), "journal.jsonl");
}

function start(overrides: Partial<AttemptStart> = {}): AttemptStart {
  return {
    attemptId: "a1",
    item: "#3",
    step: "plan",
    phase: null,
    commit: "f9678dc",
    skillVersion: "plan@1",
    setupVersion: "setup@1",
    profile: "default",
    model: "claude-opus-5-5",
    effort: "high",
    place: "local",
    round: 1,
    startedAt: "2026-12-01T09:00:00Z",
    ...overrides,
  };
}

function end(overrides: Partial<AttemptEnd> = {}): AttemptEnd {
  return {
    attemptId: "a1",
    item: "#3",
    endedAt: "2026-12-01T09:04:10Z",
    tokens: { input: 12000, output: 800, cacheRead: 40000, cacheWrite: 0 },
    outcome: "completed",
    ...overrides,
  } as AttemptEnd;
}

describe("journal", () => {
  it("shows a started attempt that never ended as interrupted", () => {
    const journal = freshJournal();
    recordStart(journal, start());

    const [attempt, ...rest] = readJournal(journal);
    assert.equal(rest.length, 0);
    assert.equal(attempt?.outcome, "interrupted");
    assert.equal(attempt?.startedAt, "2026-12-01T09:00:00.000Z");
    assert.equal(attempt?.endedAt, null);
    assert.equal(attempt?.costSource, "unknown");
  });

  it("keeps one attempt when the same start and end are written twice", () => {
    const journal = freshJournal();
    assert.equal(recordStart(journal, start()), true);
    assert.equal(recordStart(journal, start()), false);
    assert.equal(recordEnd(journal, end({ reportedCostUsd: 0.42 })), true);
    assert.equal(recordEnd(journal, end({ reportedCostUsd: 0.42 })), false);

    const lines = readFileSync(journal, "utf8")
      .split("\n")
      .filter((line) => line !== "");
    assert.equal(lines.length, 2);
    const attempts = readJournal(journal);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.outcome, "completed");
    assert.equal(attempts[0]?.costUsd, 0.42);
  });

  it("throws on a second start or end of an attempt that differs from the first, and keeps the first (#17)", () => {
    const journal = freshJournal();
    recordStart(journal, start());
    assert.throws(
      () => recordStart(journal, start({ model: "claude-sonnet-5-5" })),
      (error: unknown) =>
        error instanceof JournalConflict &&
        /another start of attempt a1/.test(error.message),
    );
    assert.throws(
      () => recordStart(journal, start({ startedAt: "2026-12-01T10:00:00Z" })),
      JournalConflict,
    );
    recordEnd(journal, end({ reportedCostUsd: 0.42 }));
    assert.throws(
      () => recordEnd(journal, end({ reportedCostUsd: 3.5 })),
      /another end of attempt a1/,
    );
    assert.throws(
      () => recordEnd(journal, end({ outcome: "failed", failureCause: "x" })),
      JournalConflict,
    );
    const [attempt] = readJournal(journal);
    assert.equal(attempt?.model, "claude-opus-5-5");
    assert.equal(attempt?.costUsd, 0.42);
  });

  it("takes a repeat whose time the clock chose, or whose token counts come in another order, as the same record (#17)", () => {
    const journal = freshJournal();
    const { startedAt: _s, ...clockStart } = start();
    assert.equal(recordStart(journal, clockStart), true);
    assert.equal(recordStart(journal, clockStart), false);
    const { endedAt: _e, ...clockEnd } = end();
    assert.equal(recordEnd(journal, clockEnd), true);
    assert.equal(
      recordEnd(journal, {
        ...clockEnd,
        tokens: { cacheWrite: 0, cacheRead: 40000, output: 800, input: 12000 },
      }),
      false,
    );
  });

  it("takes a repeat of an end written before ends carried the item as the same record", () => {
    const journal = freshJournal();
    recordEnd(journal, end({ item: null }));
    const old = readFileSync(journal, "utf8").replace(',"item":null', "");
    assert.doesNotMatch(old, /"item"/);
    writeFileSync(journal, old);
    assert.equal(recordEnd(journal, end({ item: null })), false);
  });

  it("starts each record on a line of its own, also after a line cut once winch had read the journal (#17)", () => {
    const journal = freshJournal();
    recordStart(journal, start());
    const written = readFileSync(journal, "utf8");
    // What the journal holds when another writer died mid-line between winch's read of the
    // journal and its append: the cut line, then exactly what the append wrote.
    const raced = freshJournal();
    mkdirSync(dirname(raced), { recursive: true });
    writeFileSync(raced, `{"v":1,"kind":"start","attemptId":"a0"${written}`);
    const attempts = readJournal(raced);
    assert.deepEqual(
      attempts.map((a) => a.attemptId),
      ["a1"],
    );
  });

  it("reads duplicates that raced past the write check as one attempt", () => {
    const journal = freshJournal();
    recordStart(journal, start());
    const line = readFileSync(journal, "utf8");
    writeFileSync(journal, line + line);

    assert.equal(readJournal(journal).length, 1);
  });

  it("stores every field of an attempt and null for what the caller lacks", () => {
    const journal = freshJournal();
    recordStart(
      journal,
      start({ commit: null, skillVersion: null, place: "ci", round: null }),
    );
    recordEnd(journal, {
      attemptId: "a1",
      item: "#3",
      endedAt: "2026-12-01T09:01:00Z",
      tokens: null,
      outcome: "failed",
      failureCause: "timeout",
    });

    assert.deepEqual(readJournal(journal), [
      {
        attemptId: "a1",
        item: "#3",
        startMissing: false,
        step: "plan",
        phase: null,
        commit: null,
        skillVersion: null,
        setupVersion: "setup@1",
        profile: "default",
        model: "claude-opus-5-5",
        effort: "high",
        place: "ci",
        round: null,
        startedAt: "2026-12-01T09:00:00.000Z",
        endedAt: "2026-12-01T09:01:00.000Z",
        tokens: null,
        costUsd: null,
        costSource: "unknown",
        outcome: "failed",
        failureCause: "timeout",
      },
    ]);
  });

  it("skips a line cut short by a crash and keeps appending whole lines", () => {
    const journal = freshJournal();
    recordStart(journal, start());
    writeFileSync(journal, `${readFileSync(journal, "utf8")}{"v":1,"kind":"st`);
    recordEnd(journal, end());

    const attempts = readJournal(journal);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.outcome, "completed");
  });

  it("counts an end whose start is missing for the item the end names, and says so (review of #11, finding 3)", () => {
    const journal = freshJournal();
    recordStart(journal, start());
    recordEnd(journal, end({ reportedCostUsd: 0.42 }));
    // The start of a2 was lost, as when a crash cuts its line; only its end is there.
    recordEnd(
      journal,
      end({
        attemptId: "a2",
        endedAt: "2026-12-01T09:30:00Z",
        reportedCostUsd: 1.5,
        outcome: "failed",
        failureCause: "agent-exit",
      }),
    );

    const attempts = readJournal(journal);
    assert.deepEqual(
      attempts.map((a) => [a.attemptId, a.item, a.startMissing, a.startedAt]),
      [
        ["a1", "#3", false, "2026-12-01T09:00:00.000Z"],
        ["a2", "#3", true, null],
      ],
    );
    const summary = summarizeItem(attempts, "#3");
    assert.equal(summary.attempts.length, 2);
    assert.equal(summary.startMissing, 1);
    assert.ok(Math.abs((summary.costUsd ?? Number.NaN) - 1.92) < 1e-9);
    assert.equal(summary.costUnknownAttempts, 0);
    const markdown = renderSummaryMarkdown(summary);
    assert.match(
      markdown,
      /^- \*\*Attempts:\*\* 2, 1 with the start record missing$/m,
    );
    assert.match(markdown, /^- \*\*Cost:\*\* <span>\$<\/span>1\.92$/m);
    assert.match(
      markdown,
      /^\| a2 \| — \| — \| — \| — \| — \| — \| — \| start record missing \| unknown \| /m,
    );
  });

  it("counts an attempt for the item its end names when its start names none (review of #16, finding 7)", () => {
    const journal = freshJournal();
    recordStart(journal, start({ item: null }));
    recordEnd(journal, end({ item: "#3", reportedCostUsd: 1 }));
    recordStart(journal, start({ attemptId: "a2", item: "#3" }));
    recordEnd(
      journal,
      end({ attemptId: "a2", item: "#4", reportedCostUsd: 2 }),
    );

    const attempts = readJournal(journal);
    assert.deepEqual(
      attempts.map((a) => [a.attemptId, a.item, a.startMissing]),
      [
        ["a1", "#3", false],
        // A start and an end that name different items: the start wins.
        ["a2", "#3", false],
      ],
    );
    const summary = summarizeItem(attempts, "#3");
    assert.equal(summary.attempts.length, 2);
    assert.equal(summary.costUsd, 3);
  });

  it("reads a journal written before the end record carried the item", () => {
    const journal = freshJournal();
    const old = [
      {
        v: 1,
        kind: "start",
        ...start(),
        startedAt: "2026-12-01T09:00:00.000Z",
      },
      {
        v: 1,
        kind: "end",
        attemptId: "a1",
        endedAt: "2026-12-01T09:04:10.000Z",
        tokens: null,
        costUsd: 0.42,
        costSource: "reported",
        outcome: "completed",
        failureCause: null,
      },
      {
        v: 1,
        kind: "end",
        attemptId: "orphan",
        endedAt: "2026-12-01T09:05:00.000Z",
        tokens: null,
        costUsd: 2,
        costSource: "reported",
        outcome: "completed",
        failureCause: null,
      },
    ];
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(
      journal,
      `${old.map((record) => JSON.stringify(record)).join("\n")}\n`,
    );

    const attempts = readJournal(journal);
    assert.deepEqual(
      attempts.map((a) => [a.attemptId, a.item, a.startMissing, a.costUsd]),
      [
        ["a1", "#3", false, 0.42],
        ["orphan", null, true, 2],
      ],
    );
    assert.equal(summarizeItem(attempts, "#3").costUsd, 0.42);
  });

  it("refuses a rate that is not a non-negative number, whatever the counts and the reported cost are (#17)", () => {
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const unknown = { input: null, output: 0, cacheRead: 0, cacheWrite: 0 };
    const bad: [string, number][] = [
      ["input", -5],
      ["output", Number.NaN],
      ["cacheRead", Number.POSITIVE_INFINITY],
      ["cacheWrite", -0.1],
    ];
    for (const [key, rate] of bad) {
      const rates = { input: 3, output: 15, [key]: rate };
      for (const tokens of [zero, unknown]) {
        assert.throws(
          () => computeCost(tokens, rates),
          new RegExp(`rates\\.${key} must be a non-negative finite number`),
          `${key} ${rate}`,
        );
      }
      assert.throws(
        () =>
          recordEnd(
            freshJournal(),
            end({ reportedCostUsd: 1, tokens: zero, rates }),
          ),
        TypeError,
      );
    }
    assert.throws(
      () =>
        computeCost(zero, {
          input: 3,
          output: null as unknown as number,
        }),
      /rates\.output must be a number: null/,
    );
    assert.equal(computeCost(zero, { input: 3, output: 15 }), 0);
  });

  it("returns no attempts for a journal that does not exist", () => {
    assert.deepEqual(readJournal(freshJournal()), []);
  });

  it("rejects numbers that cannot be true", () => {
    const journal = freshJournal();
    assert.throws(() => recordStart(journal, start({ round: -1 })), TypeError);
    assert.throws(
      () => recordEnd(journal, end({ reportedCostUsd: Number.NaN })),
      TypeError,
    );
    assert.throws(
      () =>
        recordEnd(
          journal,
          end({
            tokens: { input: 1.5, output: 0, cacheRead: 0, cacheWrite: 0 },
          }),
        ),
      TypeError,
    );
    assert.throws(
      () => recordStart(journal, start({ startedAt: "yesterday" })),
      TypeError,
    );
  });

  it("defaults to a git-ignored folder in the repository", () => {
    assert.equal(defaultJournalPath("/repo"), join("/repo", DEFAULT_JOURNAL));
    const ignored = readFileSync(
      new URL("../.gitignore", import.meta.url),
      "utf8",
    ).split("\n");
    assert.ok(ignored.includes(`${DEFAULT_JOURNAL.split("/")[0]}/`));
  });
});

describe("cost", () => {
  const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

  function costOf(overrides: Partial<AttemptEnd>) {
    const journal = freshJournal();
    recordStart(journal, start());
    recordEnd(journal, end(overrides));
    const [attempt] = readJournal(journal);
    return { costUsd: attempt?.costUsd, costSource: attempt?.costSource };
  }

  it("stores a cost the agent reports as reported, even when rates are given", () => {
    assert.deepEqual(costOf({ reportedCostUsd: 1.25, rates }), {
      costUsd: 1.25,
      costSource: "reported",
    });
  });

  it("computes the cost from tokens and rates and marks it computed", () => {
    assert.deepEqual(
      costOf({
        tokens: {
          input: 1_000_000,
          output: 100_000,
          cacheRead: 0,
          cacheWrite: 0,
        },
        rates,
      }),
      { costUsd: 4.5, costSource: "computed" },
    );
  });

  it("leaves the cost unknown without rates", () => {
    assert.deepEqual(costOf({}), { costUsd: null, costSource: "unknown" });
  });

  it("leaves the cost unknown without tokens", () => {
    assert.deepEqual(costOf({ tokens: null, rates }), {
      costUsd: null,
      costSource: "unknown",
    });
  });

  it("does not compute a cost when a token kind has no rate or no count", () => {
    const tokens = { input: 10, output: 10, cacheRead: 10, cacheWrite: 0 };
    assert.equal(computeCost(tokens, { input: 3, output: 15 }), null);
    assert.equal(computeCost({ ...tokens, cacheWrite: null }, rates), null);
    assert.deepEqual(costOf({ tokens, rates: { input: 3, output: 15 } }), {
      costUsd: null,
      costSource: "unknown",
    });
  });
});

// The fixed set of attempts behind test/fixtures/metrics-summary.expected.txt.
function writeFixture(journal: string): void {
  recordStart(journal, start());
  recordEnd(journal, end({ reportedCostUsd: 0.42 }));

  recordStart(
    journal,
    start({
      attemptId: "a2",
      step: "phase",
      phase: "1",
      profile: "cheap",
      model: "claude-sonnet-5-5",
      effort: "medium",
      place: "ci",
      startedAt: "2026-12-01T09:10:00Z",
    }),
  );
  recordEnd(
    journal,
    end({
      attemptId: "a2",
      endedAt: "2026-12-01T09:35:30Z",
      tokens: { input: 30000, output: 6000, cacheRead: 0, cacheWrite: 0 },
      rates: { input: 3, output: 15 },
    }),
  );

  recordStart(
    journal,
    start({
      attemptId: "a3",
      step: "review",
      place: "ci",
      startedAt: "2026-12-01T09:40:00Z",
    }),
  );
  recordEnd(journal, {
    attemptId: "a3",
    item: "#3",
    endedAt: "2026-12-01T09:41:05Z",
    tokens: null,
    outcome: "failed",
    failureCause: "timeout",
  });

  recordStart(
    journal,
    start({
      attemptId: "a4",
      step: "phase",
      phase: "2",
      round: 2,
      profile: "cheap",
      model: "claude-sonnet-5-5",
      effort: "medium",
      startedAt: "2026-12-01T10:00:00Z",
    }),
  );

  recordStart(
    journal,
    start({ attemptId: "b1", item: "#4", startedAt: "2026-12-01T11:00:00Z" }),
  );
  recordEnd(
    journal,
    end({
      attemptId: "b1",
      endedAt: "2026-12-01T11:30:00Z",
      reportedCostUsd: 9,
      outcome: "blocked",
    }),
  );
}

describe("summary", () => {
  const journal = freshJournal();
  writeFixture(journal);
  const summary = summarizeItem(readJournal(journal), "#3");

  it("has one row per attempt of the item, in journal order", () => {
    assert.deepEqual(
      summary.attempts.map((a) => [a.attemptId, a.outcome, a.durationMs]),
      [
        ["a1", "completed", 250_000],
        ["a2", "completed", 1_530_000],
        ["a3", "failed", 65_000],
        ["a4", "interrupted", null],
      ],
    );
  });

  it("sums only known costs and flags computed and unknown parts", () => {
    assert.ok(Math.abs((summary.costUsd ?? Number.NaN) - 0.6) < 1e-9);
    assert.equal(summary.costIncludesComputed, true);
    assert.equal(summary.costUnknownAttempts, 2);
  });

  it("totals time, tokens and rounds", () => {
    assert.equal(summary.durationMs, 1_845_000);
    assert.equal(summary.durationIncomplete, true);
    assert.equal(summary.interrupted, 1);
    assert.deepEqual(summary.tokens, {
      input: 42000,
      output: 6800,
      cacheRead: 40000,
      cacheWrite: 0,
      incomplete: true,
    });
    assert.equal(summary.rounds, 2);
  });

  it("raises no cost flags when every cost is reported", () => {
    const other = summarizeItem(readJournal(journal), "#4");
    assert.equal(other.costUsd, 9);
    assert.equal(other.costIncludesComputed, false);
    assert.equal(other.costUnknownAttempts, 0);
  });

  it("has no cost when every cost is unknown", () => {
    const only = summarizeItem(
      readJournal(journal).filter((a) => a.attemptId === "a3"),
      "#3",
    );
    assert.equal(only.costUsd, null);
    assert.equal(only.costUnknownAttempts, 1);
  });
});

describe("markdown", () => {
  it("renders a fixed set of attempts as the stored expected text", () => {
    const journal = freshJournal();
    writeFixture(journal);
    const expected = readFileSync(
      new URL("fixtures/metrics-summary.expected.txt", import.meta.url),
      "utf8",
    );

    assert.equal(
      renderSummaryMarkdown(summarizeItem(readJournal(journal), "#3")),
      expected,
    );
  });

  it("keeps table cells from breaking the table", () => {
    const journal = freshJournal();
    recordStart(journal, start());
    recordEnd(journal, {
      attemptId: "a1",
      item: "#3",
      endedAt: "2026-12-01T09:00:01Z",
      tokens: null,
      outcome: "failed",
      failureCause: "exit 1 | stderr\nsecond line",
    });
    const markdown = renderSummaryMarkdown(
      summarizeItem(readJournal(journal), "#3"),
    );

    assert.match(
      markdown,
      /\| failed\\: exit 1 \\\| stderr<br>second line \|\n/,
    );
    assert.match(markdown, /- \*\*Cost:\*\* unknown\n/);
  });
});

describe("review findings", () => {
  it("M1: treats a cost that overflows to Infinity as unknown, not computed", () => {
    const tokens = {
      input: Number.MAX_SAFE_INTEGER,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
    const rates = { input: Number.MAX_VALUE, output: 1 };
    assert.equal(computeCost(tokens, rates), null);
    const journal = freshJournal();
    recordStart(journal, start());
    recordEnd(journal, end({ tokens, rates }));
    const [attempt] = readJournal(journal);
    assert.equal(attempt?.costUsd, null);
    assert.equal(attempt?.costSource, "unknown");
  });

  it("M4: rejects an outcome it does not know and a failure without a cause", () => {
    const journal = freshJournal();
    recordStart(journal, start());
    for (const bad of [
      { outcome: "done" },
      { outcome: "failed" },
      { outcome: "failed", failureCause: "" },
      { outcome: "failed", failureCause: "  " },
      { outcome: "failed", failureCause: 3 },
    ]) {
      assert.throws(
        () => recordEnd(journal, { ...end(), ...bad } as unknown as AttemptEnd),
        TypeError,
        JSON.stringify(bad),
      );
    }
    assert.equal(readJournal(journal)[0]?.outcome, "interrupted");
  });

  it("M5: stores input and output counts the agent did not report as null and carries them through", () => {
    const journal = freshJournal();
    const tokens = { input: null, output: 50, cacheRead: 10, cacheWrite: 0 };
    assert.equal(
      computeCost(tokens, { input: 3, output: 15, cacheRead: 0.3 }),
      null,
    );
    recordStart(journal, start());
    recordEnd(
      journal,
      end({ tokens, rates: { input: 3, output: 15, cacheRead: 0.3 } }),
    );
    recordStart(journal, start({ attemptId: "a2" }));
    recordEnd(
      journal,
      end({
        attemptId: "a2",
        tokens: { input: 100, output: null, cacheRead: 0, cacheWrite: 0 },
      }),
    );
    const attempts = readJournal(journal);
    assert.deepEqual(attempts[0]?.tokens, tokens);
    assert.equal(attempts[0]?.costSource, "unknown");
    assert.deepEqual(summarizeItem(attempts, "#3").tokens, {
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 0,
      incomplete: true,
    });
    assert.match(
      renderSummaryMarkdown(summarizeItem(attempts, "#3")),
      /\| unknown \/ 50 \/ 10 \/ 0 \|/,
    );
  });
});

describe("token totals with one unknown count (review of #14, finding 7)", () => {
  // Each item has exactly one unknown count and every other count known, so only the branch
  // for that kind can mark the totals incomplete.
  function totalsWith(tokens: AttemptEnd["tokens"]) {
    const journal = freshJournal();
    recordStart(journal, start({ attemptId: "k1" }));
    recordEnd(
      journal,
      end({
        attemptId: "k1",
        tokens: { input: 7, output: 3, cacheRead: 2, cacheWrite: 1 },
      }),
    );
    recordStart(journal, start({ attemptId: "k2" }));
    recordEnd(journal, end({ attemptId: "k2", tokens }));
    return summarizeItem(readJournal(journal), "#3").tokens;
  }

  it("an unknown input count marks the totals incomplete and adds nothing", () => {
    assert.deepEqual(
      totalsWith({ input: null, output: 10, cacheRead: 20, cacheWrite: 30 }),
      { input: 7, output: 13, cacheRead: 22, cacheWrite: 31, incomplete: true },
    );
  });

  it("an unknown output count marks the totals incomplete and adds nothing", () => {
    assert.deepEqual(
      totalsWith({ input: 10, output: null, cacheRead: 20, cacheWrite: 30 }),
      { input: 17, output: 3, cacheRead: 22, cacheWrite: 31, incomplete: true },
    );
  });

  it("all counts known leaves the totals complete", () => {
    assert.deepEqual(
      totalsWith({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }),
      {
        input: 17,
        output: 23,
        cacheRead: 32,
        cacheWrite: 41,
        incomplete: false,
      },
    );
  });
});
