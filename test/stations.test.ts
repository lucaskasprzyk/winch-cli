import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { type ExecutionRecord, emptyRecord } from "../src/record.ts";
import { admitted, type ItemView, locate } from "../src/stations.ts";
import type { ArtifactFacts } from "../src/steps.ts";

// The gate before the phases (#40): no phase starts without an admission of the plan the item
// branch holds now, and an admission counts only with the approving review committed beside it.

const PLAN = Buffer.from("# Plan\n");
const PLAN_SHA = createHash("sha256").update(PLAN).digest("hex");

function view(
  record: Partial<ExecutionRecord>,
  review: ArtifactFacts | null,
): ItemView {
  const files: Record<string, Buffer> = {
    "requirements.md": Buffer.from("# R\n"),
    "plan.md": PLAN,
  };
  return {
    record: { ...emptyRecord("1"), ...record },
    limits: {
      budgetUsd: null,
      rounds: 3,
      fixAttempts: 2,
      checkSeconds: 600,
    } as ItemView["limits"],
    committed: (name) => files[name] ?? null,
    facts: (step) => {
      if (step === "plan") return { complete: true, questions: [], phases: 1 };
      if (step === "plan-review") return review;
      return null;
    },
  };
}

const ROUND_1 = { planReview: [{ round: 1, fixAttempts: 0 }], codeReview: [] };
const APPROVE: ArtifactFacts = {
  verdict: "approve",
  round: 1,
  planSha256: PLAN_SHA,
};

describe("the admission before the phases (#40)", () => {
  it("goes on to phase 1 with the admission of the committed plan and its approving review", () => {
    const v = view(
      {
        rounds: ROUND_1,
        admission: { planSha256: PLAN_SHA, way: "review", round: 1 },
      },
      APPROVE,
    );
    assert.equal(admitted(v), true);
    assert.deepEqual(locate(v), {
      at: { station: "phase", phase: 1, round: null, opens: null, back: null },
    });
  });

  it("does not start a phase when plan.md differs from admission.planSha256", () => {
    const v = view(
      {
        rounds: ROUND_1,
        admission: { planSha256: "c".repeat(64), way: "review", round: 1 },
      },
      { ...APPROVE, planSha256: "c".repeat(64) },
    );
    assert.equal(admitted(v), false);
    assert.deepEqual(locate(v), {
      at: {
        station: "plan-review",
        phase: null,
        round: 2,
        opens: "planReview",
        back: null,
      },
    });
  });

  it("admits nothing without the approving review of that plan and round on the branch", () => {
    const admission = {
      planSha256: PLAN_SHA,
      way: "review" as const,
      round: 1,
    };
    for (const review of [
      null,
      { ...APPROVE, verdict: "request-changes" as const },
      { round: 1, planSha256: PLAN_SHA },
      { ...APPROVE, round: 2 },
      { ...APPROVE, planSha256: "d".repeat(64) },
    ]) {
      const v = view({ rounds: ROUND_1, admission }, review);
      assert.equal(admitted(v), false, JSON.stringify(review));
      assert.equal(
        (locate(v) as { at?: { station: string } }).at?.station,
        review?.verdict === "request-changes" ? "plan" : "plan-review",
      );
    }
    // The review approves the committed plan, but the admission names another one.
    const another = view(
      {
        rounds: ROUND_1,
        admission: { ...admission, planSha256: "e".repeat(64) },
      },
      APPROVE,
    );
    assert.equal(admitted(another), false);
    assert.equal(
      (locate(another) as { at?: { station: string } }).at?.station,
      "plan-review",
    );
    // A way of admission winch does not build yet admits nothing here.
    const unreviewed = view(
      { rounds: ROUND_1, admission: { ...admission, way: "unreviewed" } },
      APPROVE,
    );
    assert.equal(admitted(unreviewed), false);
    assert.equal(
      (locate(unreviewed) as { at?: { station: string } }).at?.station,
      "plan-review",
    );
  });
});

describe("the plan and a request for changes (#40)", () => {
  it("writes the plan again only for a request-changes of the loop's last round", () => {
    const request: ArtifactFacts = {
      verdict: "request-changes",
      round: 1,
      planSha256: PLAN_SHA,
    };
    assert.deepEqual(locate(view({ rounds: ROUND_1 }, request)), {
      at: { station: "plan", phase: null, round: 1, opens: null, back: null },
    });
    // A review of round 99, or one without a round, is not this loop's: the plan is reviewed again. One ahead of
    // the record opens a new round (reviewRound() takes the open one as done); one without a round is behind it.
    for (const [review, round] of [
      [{ ...request, round: 99 }, 2],
      [{ verdict: "request-changes" as const, planSha256: PLAN_SHA }, 1],
    ] as const) {
      assert.deepEqual(
        locate(view({ rounds: ROUND_1 }, review)),
        {
          at: {
            station: "plan-review",
            phase: null,
            round,
            opens: "planReview",
            back: null,
          },
        },
        JSON.stringify(review),
      );
    }
    // With no round opened, a request-changes a person committed starts the review at round 1.
    assert.deepEqual(locate(view({}, request)), {
      at: {
        station: "plan-review",
        phase: null,
        round: 1,
        opens: "planReview",
        back: null,
      },
    });
  });
});
