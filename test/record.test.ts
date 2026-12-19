import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { OwnFileError, ownPathProblem, writeOwnFile } from "../src/files.ts";
import type { Attempt } from "../src/metrics.ts";
import { metricsCommentContent } from "../src/metrics-comment.ts";
import {
  countAttempt,
  type ExecutionRecord,
  emptyRecord,
  parseRecord,
  RecordError,
  serializeRecord,
} from "../src/record.ts";

const scratch = mkdtempSync(join(tmpdir(), "winch-record-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const V1_KEYS = [
  "format",
  "version",
  "item",
  "pullRequest",
  "stateComment",
  "counters",
  "publishing",
];
const V2_KEYS = [...V1_KEYS, "rounds", "admission", "phases", "stopped"];
const V4_KEYS = [...V2_KEYS, "attempts"];

/** A record as winch 0.0.1 wrote it, with every key of version 1 filled. */
const V1_TEXT = `{
  "format": "winch-execution-record",
  "version": 1,
  "item": "6",
  "pullRequest": {
    "id": "7",
    "url": "https://github.com/acme/widgets/pull/7",
    "metricsComment": "3003",
    "openedEvent": null
  },
  "stateComment": "3002",
  "counters": {
    "attempts": 2,
    "knownCostUsd": 0.1,
    "unknownCostAttempts": 1
  },
  "publishing": {
    "attempt": "a1",
    "step": "plan",
    "artifact": "plan.md",
    "sha256": "${"0".repeat(64)}"
  }
}
`;

const COMMIT = "a".repeat(40);

/** A version 4 record with every key filled. */
function fullRecord(): ExecutionRecord {
  return {
    ...emptyRecord("6"),
    pullRequest: {
      id: "7",
      url: "https://github.com/acme/widgets/pull/7",
      metricsComment: "3003",
      openedEvent: null,
      reviewComments: [],
    },
    stateComment: "3002",
    counters: countAttempt(countAttempt(emptyRecord("6").counters, 0.1), null),
    publishing: {
      attempt: "a1",
      step: "plan",
      artifact: "plan.md",
      sha256: "0".repeat(64),
    },
    rounds: {
      planReview: [
        { round: 1, fixAttempts: 0 },
        { round: 2, fixAttempts: 0 },
      ],
      codeReview: [{ round: 1, fixAttempts: 2 }],
    },
    admission: { planSha256: "1".repeat(64), way: "review", round: 2 },
    phases: [
      { phase: 1, commit: COMMIT, fixAttempts: 1, humanCheck: "asked" },
      { phase: 2, commit: null, fixAttempts: 0, humanCheck: null },
    ],
    stopped: { reason: "budget", step: "review", round: 1 },
    attempts: [
      { station: "plan", phase: null, round: null, back: null, again: 1 },
      { station: "review", phase: null, round: 2, back: 1, again: 2 },
    ],
  };
}

function v2Data(): Record<string, unknown> {
  return JSON.parse(serializeRecord(fullRecord()));
}

describe("the execution record", () => {
  it("reads back what it writes, as version 4 with its keys in order", () => {
    const record = fullRecord();
    const text = serializeRecord(record);
    const data = JSON.parse(text);
    assert.equal(data.format, "winch-execution-record");
    assert.equal(data.version, 4);
    assert.deepEqual(Object.keys(data), V4_KEYS);
    assert.deepEqual(parseRecord(text), record);
    assert.deepEqual(record.counters, {
      attempts: 2,
      knownCostUsd: 0.1,
      unknownCostAttempts: 1,
    });
  });

  it("reads a version 1 record as version 4 with the new keys empty, and writes it back as version 4", () => {
    const record = parseRecord(V1_TEXT);
    assert.deepEqual(record, {
      ...fullRecord(),
      rounds: { planReview: [], codeReview: [] },
      admission: null,
      phases: [],
      stopped: null,
      attempts: [],
    });
    const text = serializeRecord(record);
    const data = JSON.parse(text);
    assert.equal(data.version, 4);
    assert.deepEqual(Object.keys(data), V4_KEYS);
    assert.deepEqual(data.rounds, { planReview: [], codeReview: [] });
    assert.equal(data.admission, null);
    assert.deepEqual(data.phases, []);
    assert.equal(data.stopped, null);
    // Everything version 1 held comes back unchanged; pullRequest also gets the version 3 key
    // reviewComments, empty.
    const before = JSON.parse(V1_TEXT);
    for (const key of V1_KEYS.slice(2)) {
      assert.deepEqual(
        data[key],
        key === "pullRequest"
          ? { ...before.pullRequest, reviewComments: [] }
          : before[key],
        key,
      );
    }
    assert.equal(serializeRecord(parseRecord(text)), text);
  });

  it("writes keys only it knows, also when the record in memory carries more", () => {
    const record = fullRecord() as ExecutionRecord & Record<string, unknown>;
    const stray = {
      ...record,
      extra: 1,
      rounds: {
        planReview: [
          { round: 1, fixAttempts: 0, extra: 1 },
          { round: 2, fixAttempts: 0 },
        ],
        codeReview: [],
      },
      admission: { ...record.admission, extra: 1 },
      phases: [
        { phase: 1, commit: null, fixAttempts: 0, humanCheck: null, extra: 1 },
      ],
      stopped: { ...record.stopped, extra: 1 },
    } as unknown as ExecutionRecord;
    assert.doesNotThrow(() => parseRecord(serializeRecord(stray)));
  });

  it("reads the example record of docs/architecture.md", () => {
    const doc = readFileSync(
      new URL("../docs/architecture.md", import.meta.url),
      "utf8",
    );
    const example =
      /A record with every key of version 2 filled[\s\S]*?```json\n([\s\S]*?)\n```/.exec(
        doc,
      )?.[1];
    assert.ok(example !== undefined, "no example in docs/architecture.md");
    const record = parseRecord(example);
    assert.equal(JSON.parse(example).version, 2);
    assert.equal(record.rounds.planReview.length, 2);
    assert.equal(record.stopped?.reason, "budget");
  });

  it("reads the phases from 1 without a gap, the last one under way", () => {
    const phases = [
      { phase: 1, commit: COMMIT, fixAttempts: 0, humanCheck: "asked" },
      { phase: 2, commit: COMMIT, fixAttempts: 2, humanCheck: null },
      { phase: 3, commit: null, fixAttempts: 1, humanCheck: "due" },
    ];
    const text = JSON.stringify({ ...v2Data(), phases });
    assert.deepEqual(parseRecord(text).phases, phases);
  });

  it("reads an unreviewed admission in round 0, before any plan review round", () => {
    const admission = {
      planSha256: "1".repeat(64),
      way: "unreviewed",
      round: 0,
    };
    const record = parseRecord(
      JSON.stringify({
        ...v2Data(),
        rounds: { planReview: [], codeReview: [] },
        admission,
      }),
    );
    assert.deepEqual(record.admission, admission);
    assert.deepEqual(record.rounds.planReview, []);
  });

  it("adds costs without binary noise", () => {
    let counters = emptyRecord("1").counters;
    for (let i = 0; i < 3; i += 1) counters = countAttempt(counters, 0.1);
    assert.equal(counters.knownCostUsd, 0.3);
  });

  const v1 = JSON.parse(V1_TEXT);
  const v2 = JSON.parse(serializeRecord(fullRecord()));
  const without = (key: string) => {
    const copy = { ...v2 };
    delete copy[key];
    return copy;
  };
  const cases: Array<[string, unknown, RegExp]> = [
    [
      "version 5",
      { ...v2, version: 5 },
      /version 5; this winch reads versions 1, 2, 3 and 4/,
    ],
    ["version 0", { ...v2, version: 0 }, /version 0;/],
    ['version "2"', { ...v2, version: "2" }, /version "2";/],
    ["no version", without("version"), /version undefined;/],
    ["another format", { ...v2, format: "x" }, /format/],
    [
      "an unknown key",
      { ...v2, extra: 1 },
      /unknown key "extra" in the record/,
    ],
    [
      "a missing key of version 1",
      { ...v2, stateComment: undefined },
      /has no "stateComment"/,
    ],
    [
      "a negative counter",
      { ...v2, counters: { ...v2.counters, attempts: -1 } },
      /counters\.attempts/,
    ],
    [
      "more unknown costs than attempts",
      { ...v1, counters: { ...v1.counters, unknownCostAttempts: 3 } },
      /larger than/,
    ],
    [
      "a cost that is not a number",
      { ...v2, counters: { ...v2.counters, knownCostUsd: "1" } },
      /knownCostUsd/,
    ],
    [
      "a pending artifact without a hash",
      { ...v2, publishing: { ...v2.publishing, sha256: "x" } },
      /sha256/,
    ],
    [
      "rounds that are a number",
      { ...v2, rounds: 0 },
      /rounds must be an object/,
    ],
    [
      "a loop that is a count",
      { ...v2, rounds: { ...v2.rounds, planReview: 2 } },
      /rounds\.planReview must be a list/,
    ],
    [
      "an unknown loop",
      { ...v2, rounds: { ...v2.rounds, fixReview: [] } },
      /unknown key "fixReview" in rounds/,
    ],
    [
      "a missing loop",
      { ...v2, rounds: { planReview: [] } },
      /rounds has no "codeReview"/,
    ],
    [
      "a round out of order",
      {
        ...v2,
        rounds: { ...v2.rounds, codeReview: [{ round: 2, fixAttempts: 0 }] },
      },
      /rounds\.codeReview\[0\]\.round must be 1/,
    ],
    [
      "a round with a negative fix count",
      {
        ...v2,
        rounds: { ...v2.rounds, codeReview: [{ round: 1, fixAttempts: -1 }] },
      },
      /rounds\.codeReview\[0\]\.fixAttempts must be a non-negative integer/,
    ],
    [
      "a round with an unknown key",
      {
        ...v2,
        rounds: {
          ...v2.rounds,
          codeReview: [{ round: 1, fixAttempts: 0, red: 1 }],
        },
      },
      /unknown key "red" in rounds\.codeReview\[0\]/,
    ],
    [
      "an admission without a way",
      { ...v2, admission: { planSha256: "1".repeat(64), round: 1 } },
      /admission has no "way"/,
    ],
    [
      "an admission of an unknown way",
      { ...v2, admission: { ...v2.admission, way: "skipped" } },
      /admission\.way must be "review" or "unreviewed"/,
    ],
    [
      "an admission whose hash is not SHA-256",
      { ...v2, admission: { ...v2.admission, planSha256: "1".repeat(40) } },
      /admission\.planSha256/,
    ],
    [
      "a reviewed admission in round 0",
      { ...v2, admission: { ...v2.admission, round: 0 } },
      /at least 1 when admission\.way is "review"/,
    ],
    [
      "an admission in a round not yet counted",
      { ...v2, admission: { ...v2.admission, round: 3 } },
      /admission\.round is larger than/,
    ],
    [
      "an admission with a negative round",
      { ...v2, admission: { ...v2.admission, way: "unreviewed", round: -1 } },
      /admission\.round must be a non-negative integer/,
    ],
    [
      "phases that are an object",
      { ...v2, phases: {} },
      /phases must be a list/,
    ],
    [
      "a phase 0",
      {
        ...v2,
        phases: [{ phase: 0, commit: null, fixAttempts: 0, humanCheck: null }],
      },
      /phases\[0\]\.phase must be 1/,
    ],
    [
      "phases that start at 2",
      {
        ...v2,
        phases: [{ phase: 2, commit: null, fixAttempts: 0, humanCheck: null }],
      },
      /phases\[0\]\.phase must be 1/,
    ],
    [
      "phases with a gap",
      {
        ...v2,
        phases: [
          { phase: 1, commit: COMMIT, fixAttempts: 0, humanCheck: null },
          { phase: 3, commit: null, fixAttempts: 0, humanCheck: null },
        ],
      },
      /phases\[1\]\.phase must be 2/,
    ],
    [
      "a phase twice",
      {
        ...v2,
        phases: [
          { phase: 1, commit: COMMIT, fixAttempts: 0, humanCheck: null },
          { phase: 1, commit: null, fixAttempts: 0, humanCheck: null },
        ],
      },
      /phases\[1\]\.phase must be 2/,
    ],
    [
      "a phase under way before a done one",
      {
        ...v2,
        phases: [
          { phase: 1, commit: null, fixAttempts: 0, humanCheck: null },
          { phase: 2, commit: COMMIT, fixAttempts: 0, humanCheck: null },
        ],
      },
      /only the last phase can be under way/,
    ],
    [
      "a phase whose commit is short",
      {
        ...v2,
        phases: [
          { phase: 1, commit: "abc123", fixAttempts: 0, humanCheck: null },
        ],
      },
      /not a full commit hash/,
    ],
    [
      "a phase with a negative fix count",
      {
        ...v2,
        phases: [{ phase: 1, commit: null, fixAttempts: -1, humanCheck: null }],
      },
      /phases\[0\]\.fixAttempts must be a non-negative integer/,
    ],
    [
      "a phase with a fractional fix count",
      {
        ...v2,
        phases: [
          { phase: 1, commit: null, fixAttempts: 0.5, humanCheck: null },
        ],
      },
      /phases\[0\]\.fixAttempts/,
    ],
    [
      "a phase with an unknown key",
      {
        ...v2,
        phases: [
          {
            phase: 1,
            commit: null,
            fixAttempts: 0,
            humanCheck: null,
            checks: "red",
          },
        ],
      },
      /unknown key "checks" in phases\[0\]/,
    ],
    [
      "a stop without a step",
      { ...v2, stopped: { reason: "budget", round: null } },
      /stopped has no "step"/,
    ],
    [
      "a stop whose reason is prose",
      { ...v2, stopped: { ...v2.stopped, reason: "Over budget" } },
      /stopped\.reason must be a code/,
    ],
    [
      "a stop in round 0",
      { ...v2, stopped: { ...v2.stopped, round: 0 } },
      /stopped\.round must be null or at least 1/,
    ],
    [
      "a stop with a negative round",
      { ...v2, stopped: { ...v2.stopped, round: -1 } },
      /stopped\.round must be a non-negative integer/,
    ],
    [
      "a stop that is a string",
      { ...v2, stopped: "budget" },
      /stopped must be an object/,
    ],
  ];
  const withoutAttempts = (record: Record<string, unknown>) => {
    const copy = { ...record };
    delete copy.attempts;
    return copy;
  };
  // The advisory comments of the code review (#45), a key of pullRequest from version 3 on.
  const withComments = (reviewComments: unknown) => ({
    ...v2,
    pullRequest: { ...v2.pullRequest, reviewComments },
  });
  cases.push(
    [
      "review comments that are not a list",
      withComments({ round: 1, id: "1" }),
      /pullRequest\.reviewComments must be a list/,
    ],
    [
      "a review comment in round 0",
      withComments([{ round: 0, id: "1" }]),
      /pullRequest\.reviewComments\[0\]\.round must be larger than the round before it, 0/,
    ],
    [
      "two review comments of one round",
      withComments([
        { round: 1, id: "1" },
        { round: 1, id: "2" },
      ]),
      /pullRequest\.reviewComments\[1\]\.round must be larger than the round before it, 1/,
    ],
    [
      "review comments out of order",
      withComments([
        { round: 2, id: "1" },
        { round: 1, id: "2" },
      ]),
      /pullRequest\.reviewComments\[1\]\.round must be larger/,
    ],
    [
      "a review comment without an id",
      withComments([{ round: 1, id: "" }]),
      /pullRequest\.reviewComments\[0\]\.id must be a non-empty string/,
    ],
    [
      "a review comment with an unknown key",
      withComments([{ round: 1, id: "1", extra: 1 }]),
      /unknown key "extra" in pullRequest\.reviewComments\[0\]/,
    ],
    [
      "a version 3 pull request without reviewComments",
      {
        ...v2,
        pullRequest: {
          id: "7",
          url: "https://github.com/acme/widgets/pull/7",
          metricsComment: null,
          openedEvent: null,
        },
      },
      /pullRequest has no "reviewComments"/,
    ],
    [
      "a version 2 pull request with reviewComments",
      { ...withoutAttempts(withComments([])), version: 2 },
      /unknown key "reviewComments" in pullRequest/,
    ],
  );
  for (const key of ["rounds", "admission", "phases", "stopped"]) {
    cases.push(
      [
        `a version 1 record with the version 2 key ${key}`,
        { ...v1, [key]: v2[key] },
        new RegExp(`unknown key "${key}" in the record`),
      ],
      [
        `a version 2 record without ${key}`,
        without(key),
        new RegExp(`the record has no "${key}"`),
      ],
    );
  }
  for (const [what, value, message] of cases) {
    it(`refuses ${what}`, () => {
      assert.throws(
        () => parseRecord(JSON.stringify(value)),
        (error: unknown) =>
          error instanceof RecordError && message.test(error.message),
      );
    });
  }

  // The keys version 4 added: `attempts`, and `humanCheck` on each phase.
  const older = (version: 2 | 3) => {
    const copy = withoutAttempts({ ...v2, version });
    copy.phases = (v2.phases as Array<Record<string, unknown>>).map(
      ({ humanCheck: _, ...phase }) => phase,
    );
    if (version === 2) {
      const { reviewComments: _, ...pr } = v2.pullRequest;
      copy.pullRequest = pr;
    }
    return copy;
  };

  for (const version of [2, 3] as const) {
    it(`reads a version ${version} record with attempts empty and humanCheck "asked" on a phase with a commit`, () => {
      const record = parseRecord(JSON.stringify(older(version)));
      assert.deepEqual(record.attempts, []);
      assert.deepEqual(
        record.phases.map((entry) => entry.humanCheck),
        ["asked", null],
      );
      const data = JSON.parse(serializeRecord(record));
      assert.equal(data.version, 4);
      assert.deepEqual(data.attempts, []);
    });

    it(`refuses a version ${version} record with the version 4 keys`, () => {
      assert.throws(
        () => parseRecord(JSON.stringify({ ...older(version), attempts: [] })),
        /unknown key "attempts" in the record/,
      );
      assert.throws(
        () =>
          parseRecord(
            JSON.stringify({
              ...older(version),
              phases: v2.phases,
            }),
          ),
        /unknown key "humanCheck" in phases\[0\]/,
      );
    });
  }

  const entry = {
    station: "plan-review",
    phase: null,
    round: 1,
    back: null,
    again: 1,
  };
  const attemptCases: Array<[string, unknown, RegExp]> = [
    ["attempts that are an object", {}, /attempts must be a list/],
    [
      "an attempts entry of an unknown station",
      [{ ...entry, station: "phase" }],
      /attempts\[0\]\.station must be/,
    ],
    [
      "an attempts entry with again 0",
      [{ ...entry, again: 0 }],
      /attempts\[0\]\.again must be at least 1/,
    ],
    [
      "an attempts entry with a fractional again",
      [{ ...entry, again: 1.5 }],
      /attempts\[0\]\.again must be a non-negative integer/,
    ],
    [
      "an attempts entry in phase 0",
      [{ ...entry, phase: 0 }],
      /attempts\[0\]\.phase must be null or at least 1/,
    ],
    [
      "an attempts entry in round 0",
      [{ ...entry, round: 0 }],
      /attempts\[0\]\.round must be null or at least 1/,
    ],
    [
      "an attempts entry with back 0",
      [{ ...entry, back: 0 }],
      /attempts\[0\]\.back must be null or at least 1/,
    ],
    [
      "an attempts entry without a back",
      [{ station: "plan", phase: null, round: null, again: 1 }],
      /attempts\[0\] has no "back"/,
    ],
    [
      "an attempts entry with an unknown key",
      [{ ...entry, extra: 1 }],
      /unknown key "extra" in attempts\[0\]/,
    ],
    [
      "two attempts entries of one place",
      [entry, { ...entry, again: 2 }],
      /attempts\[1\] repeats an earlier entry/,
    ],
  ];
  for (const [what, attempts, message] of attemptCases) {
    it(`refuses ${what}`, () => {
      assert.throws(
        () => parseRecord(JSON.stringify({ ...v2, attempts })),
        (error: unknown) =>
          error instanceof RecordError && message.test(error.message),
      );
    });
  }

  it("keeps two entries of attempts that differ in one place", () => {
    const attempts = [entry, { ...entry, round: 2 }, { ...entry, back: 1 }];
    assert.deepEqual(
      parseRecord(JSON.stringify({ ...v2, attempts })).attempts,
      attempts,
    );
  });

  for (const humanCheck of ["done", true, undefined]) {
    it(`refuses a humanCheck of ${String(humanCheck)}`, () => {
      const phases = [{ ...v2.phases[0], humanCheck }];
      assert.throws(
        () => parseRecord(JSON.stringify({ ...v2, phases })),
        /humanCheck/,
      );
    });
  }

  for (const humanCheck of [null, "due", "asked"]) {
    it(`reads a humanCheck of ${String(humanCheck)}`, () => {
      const phases = [{ ...v2.phases[0], humanCheck }];
      assert.equal(
        parseRecord(JSON.stringify({ ...v2, phases })).phases[0]?.humanCheck,
        humanCheck,
      );
    });
  }

  it("refuses text that is not JSON", () => {
    assert.throws(() => parseRecord("{"), RecordError);
  });
});

function attempt(
  id: string,
  outcome: Attempt["outcome"],
  costUsd: number | null,
): Attempt {
  return {
    attemptId: id,
    item: "6",
    startMissing: false,
    step: "plan",
    phase: null,
    commit: null,
    skillVersion: null,
    setupVersion: null,
    profile: "p",
    model: "m",
    effort: null,
    place: "local",
    round: null,
    startedAt: "2026-12-04T10:00:00.000Z",
    endedAt: outcome === "interrupted" ? null : "2026-12-04T10:01:00.000Z",
    tokens: null,
    costUsd,
    costSource: costUsd === null ? "unknown" : "reported",
    outcome,
    failureCause: outcome === "failed" ? "agent-exit" : null,
  };
}

function field(
  content: ReturnType<typeof metricsCommentContent>,
  name: string,
) {
  return content.fields.find((f) => f.name === name)?.value;
}

describe("the metrics comment: totals from the record, rows from this machine (rule 6)", () => {
  it("takes the totals from the counters and says that the table holds fewer attempts", () => {
    const content = metricsCommentContent(
      "6",
      { attempts: 3, knownCostUsd: 1.5, unknownCostAttempts: 1 },
      [attempt("a3", "completed", 0.5)],
    );
    assert.equal(field(content, "Attempts"), "3");
    assert.equal(
      field(content, "Cost"),
      "$1.50, without 1 attempt of unknown cost",
    );
    assert.equal(
      field(content, "Recorded here"),
      "The table and the time, token and round totals show only the 1 of 3 attempts recorded on this machine.",
    );
    assert.equal(content.sections[0]?.table?.rows.length, 1);
  });

  it("says nothing more when the journal holds every attempt", () => {
    const content = metricsCommentContent(
      "6",
      { attempts: 2, knownCostUsd: 0.5, unknownCostAttempts: 1 },
      [attempt("a1", "failed", null), attempt("a2", "completed", 0.5)],
    );
    assert.equal(field(content, "Recorded here"), undefined);
    assert.equal(field(content, "Attempts"), "2");
    assert.equal(content.sections[0]?.table?.rows.length, 2);
  });

  it("shows an unknown total cost as unknown, and names attempts interrupted here", () => {
    const content = metricsCommentContent(
      "6",
      { attempts: 1, knownCostUsd: 0, unknownCostAttempts: 1 },
      [attempt("a1", "completed", null), attempt("a2", "interrupted", null)],
    );
    assert.equal(field(content, "Cost"), "unknown");
    assert.equal(
      field(content, "Attempts"),
      "1, and 1 interrupted on this machine",
    );
    assert.equal(field(content, "Recorded here"), undefined);
  });
});

describe("winch's own files are written through real directories only", () => {
  it("replaces a file that has another hard link without writing into it", () => {
    const dir = mkdtempSync(join(scratch, "hard-"));
    const outside = join(dir, "outside");
    writeFileSync(outside, "outside\n");
    mkdirSync(join(dir, "repo", "a"), { recursive: true });
    linkSync(outside, join(dir, "repo", "a", "own"));
    writeOwnFile(join(dir, "repo"), "a/own", "winch\n");
    assert.equal(readFileSync(outside, "utf8"), "outside\n");
    assert.equal(
      readFileSync(join(dir, "repo", "a", "own"), "utf8"),
      "winch\n",
    );
  });

  it("refuses a link on the way, and with repair removes the link and not its target", () => {
    const dir = mkdtempSync(join(scratch, "link-"));
    const target = join(dir, "target");
    mkdirSync(target);
    writeFileSync(join(target, "own"), "outside\n");
    mkdirSync(join(dir, "repo"));
    symlinkSync(target, join(dir, "repo", "a"));
    assert.equal(
      ownPathProblem(join(dir, "repo"), "a/own"),
      "a is a symbolic link",
    );
    assert.throws(
      () => writeOwnFile(join(dir, "repo"), "a/own", "winch\n"),
      OwnFileError,
    );
    assert.deepEqual(
      writeOwnFile(join(dir, "repo"), "a/own", "winch\n", { repair: true }),
      ["a"],
    );
    assert.equal(readFileSync(join(target, "own"), "utf8"), "outside\n");
    assert.equal(
      readFileSync(join(dir, "repo", "a", "own"), "utf8"),
      "winch\n",
    );
  });

  it("refuses a directory, a FIFO or a file in the way, and with repair replaces them without writing into them", () => {
    const dir = mkdtempSync(join(scratch, "shape-"));
    const outside = mkdtempSync(join(scratch, "outside-"));
    writeFileSync(join(outside, "kept"), "outside\n");
    mkdirSync(join(dir, "own"));
    writeFileSync(join(dir, "own", "inside"), "agent\n");
    symlinkSync(outside, join(dir, "own", "link"));
    writeFileSync(join(dir, "file"), "x");
    execFileSync("mkfifo", [join(dir, "fifo")]);
    assert.equal(ownPathProblem(dir, "own"), "own is not a regular file");
    assert.equal(ownPathProblem(dir, "file/own"), "file is not a directory");
    assert.equal(ownPathProblem(dir, "fifo"), "fifo is not a regular file");
    for (const rel of ["own", "file/own", "fifo"]) {
      assert.throws(() => writeOwnFile(dir, rel, "winch\n"), OwnFileError);
    }
    assert.deepEqual(writeOwnFile(dir, "own", "winch\n", { repair: true }), [
      "own",
    ]);
    assert.deepEqual(
      writeOwnFile(dir, "file/own", "winch\n", { repair: true }),
      ["file"],
    );
    assert.deepEqual(writeOwnFile(dir, "fifo", "winch\n", { repair: true }), [
      "fifo",
    ]);
    for (const rel of ["own", "file/own", "fifo"]) {
      assert.equal(readFileSync(join(dir, rel), "utf8"), "winch\n");
    }
    assert.equal(readFileSync(join(outside, "kept"), "utf8"), "outside\n");
  });
});
