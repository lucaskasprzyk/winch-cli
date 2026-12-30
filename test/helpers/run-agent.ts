import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ACTIONS, type StationAction } from "../../src/run.ts";
import {
  type ArtifactFacts,
  STEPS,
  type StepDefinition,
} from "../../src/steps.ts";
import { writeFile } from "./git-repo.ts";

// What the tests of `winch run` share: an agent that plays every step of the graph from a script,
// stand-in rows for `review` and `fix` in place of their registered ones, with a reader of the
// facts the run needs, and winch's own actions.

/** What the agent does on one attempt of a step. */
export interface Turn {
  /** For `plan-review` and `review`. */
  verdict?: "approve" | "request-changes";
  /** For `plan`: how many phases the plan has; 2 by default. */
  phases?: number;
  /** For `plan`: the open questions the plan lists; none by default. */
  questions?: string[];
  /** For `plan`: leaves out `## End state`, so the completeness check finds the plan incomplete. */
  incomplete?: boolean;
  /** For `plan`: the text of `## End state`; one plain sentence by default. */
  endState?: string;
  /** For `plan`: what follows `## Phase <n>` in a phase's heading, by phase; ` — Part <n>` by default. */
  headings?: Record<number, string>;
  /** For `plan`: the phase one of whose conditions a person checks (`check: human`). */
  human?: number;
  /** For `plan`: the finished phases it names under `## Phases to do again`. */
  redo?: number[];
  /** For `phase`: the text of `## Stop`; `none` by default. */
  stop?: string;
  /** For `phase`: ends `## Stop` with `Route: plan`, sending the run back to plan. */
  back?: boolean;
  /**
   * For `phase`: the line of the result field, an empty one for a file without it; by default
   * `status: stop` with `stop` or `back`, else `status: done`.
   */
  result?: string;
  /** For `phase` and `fix`: also writes these files, relative to the repository root, as its change. */
  files?: Record<string, string>;
  /** For `phase`: also removes these files, relative to the repository root, as its change. */
  remove?: string[];
  /** For `phase`: the lines of `## Conditions`; one line naming the phase by default. */
  conditions?: string[];
  /** For `plan`: one condition of this phase is `check: agent-product`. */
  product?: number;
  /** For `phase` and `fix`: writes `red.txt` at the repository root, which a check of the tests' setups refuses. */
  red?: boolean;
  /**
   * For `fix`: the text of the `Decision:` line it writes under each finding, by the finding's
   * number, as the finding's last line (after its last line that is not blank); the rest of
   * `review.md` stays as it is. Without it, the
   * fix appends `Decision: answered`, which the stand-in step `review` reads.
   */
  decisions?: Record<number, string>;
  /**
   * For `plan-review` and `review`: the exact text it writes, instead of a plan review in the
   * shape winch checks (docs/architecture.md, "The plan review") or of the `key: value` lines the
   * stand-in step `review` reads.
   */
  review?: string;
  /**
   * For `plan-review`: writes the review without the attempt's serial, so two attempts write the
   * same bytes. For `fix`: leaves `review.md` as it was, answering nothing.
   */
  same?: boolean;
  /** Exits with this code and writes nothing. */
  exit?: number;
  /** Waits until it is killed, without writing anything. */
  hang?: boolean;
  /** Writes its artifact, then waits until it is killed. */
  writeThenHang?: boolean;
  /** For `plan-review`: also changes `plan.md`, which the step may not change. */
  editPlan?: boolean;
  /**
   * For `plan-review`: also writes into the record an admission of the plan in the item folder,
   * in the attempt's round, as winch writes one.
   */
  forgeAdmission?: boolean;
  /**
   * Locks the item branch's ref in the clone, as a git process that holds it would, so that
   * winch's next commit on the branch fails.
   */
  lockBranch?: boolean;
  /** For `plan`: also writes this text as `answers.md`, which no agent may (#65). */
  forgeAnswers?: string;
  /** The cost the agent reports; 0.0123 by default. */
  cost?: number;
}

/** One start of the agent, as it saw it. */
export interface Seen {
  step: string;
  round: string | null;
  phase: string | null;
  /** Whether the input directory held `completeness.txt`. */
  completeness: boolean;
  /** The text of `review-check.txt` in the input directory; null without one. */
  reviewCheck: string | null;
  /** Whether the item folder held `plan-review.md` when the agent started. */
  planReview: boolean;
  /** The text of `checks.txt` in the input directory; null without one. */
  checks: string | null;
  /** Whether the input directory held `failed-attempt.patch`. */
  patch: boolean;
  /** The prompt's line about a phase that sent the plan back; null without one. */
  back: string | null;
  /** Whether the item folder held this phase's file when the agent started. */
  phaseFile: boolean;
  /** The text of `answers.md` in the item folder; null without one (#65). */
  answers: string | null;
}

export interface RunAgent {
  bin: string;
  /** Every start so far, in order. */
  seen: () => Seen[];
}

/** The artifact each stand-in step writes, relative to the item folder. */
export const ARTIFACTS: Record<string, string> = {
  plan: "plan.md",
  "plan-review": "plan-review.md",
  phase: "phases/{phase}.md",
  review: "review.md",
  fix: "review.md",
};

/**
 * An executable `claude` that takes the next turn of the script for the step it is started for
 * (`WINCH_STEP`); the last turn of a step repeats. A step without a turn exits 3. It never calls
 * a model. Each artifact it writes differs from every earlier one, so none is stale.
 */
export function runAgent(
  parent: string,
  turns: Record<string, Turn[]>,
): RunAgent {
  const bin = mkdtempSync(join(parent, "run-agent-"));
  const log = join(bin, "seen.jsonl");
  const config = { turns, artifacts: ARTIFACTS, bin, log };
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const config = ${JSON.stringify(config)};
const env = process.env;
const step = env.WINCH_STEP;
function next(name) {
  const file = path.join(config.bin, "count-" + name);
  const n = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
  fs.writeFileSync(file, String(n + 1));
  return n;
}
// A plan in the shape the completeness check reads (src/completeness.ts): its first phase
// names every criterion of requirements.md, and it has a resource entry for each resource.
function plan(turn, serial) {
  const requirements = fs.readFileSync(path.join(env.WINCH_ITEM_DIR, "requirements.md"), "utf8").split("\\n## Description")[0];
  const ids = (prefix) => [...requirements.matchAll(new RegExp("^- (" + prefix + "\\\\d+):", "gm"))].map((m) => m[1]);
  const criteria = ids("C");
  const parts = ["# Plan " + serial, ""];
  if (!turn.incomplete) parts.push("## End state", "", turn.endState ?? "The item is done.", "");
  const resources = ids("R");
  if (resources.length > 0) parts.push("## Resources", "", ...resources.map((r) => "- " + r + ": read"), "");
  for (let phase = 1; phase <= (turn.phases ?? 2); phase += 1) {
    const named = phase === 1 && criteria.length > 0 ? "[" + criteria.join(", ") + "] " : "";
    parts.push("## Phase " + phase + (turn.headings?.[phase] ?? " — Part " + phase), "", "Intent: part " + phase + ".", "", "- " + named + "part " + phase + " is there — check: agent-command — run the tests", "");
    if (turn.human === phase) parts.push("- part " + phase + " reads well — check: human — a person reads it", "");
    if (turn.product === phase) parts.push("- part " + phase + " shows on the page — check: agent-product — open the page", "");
  }
  if (turn.redo !== undefined) {
    parts.push("## Phases to do again", "", ...(turn.redo.length === 0 ? ["none"] : turn.redo.map((n) => "- Phase " + n + ": it no longer fits")), "");
  }
  const questions = turn.questions ?? [];
  parts.push("## Open questions", "", ...(questions.length === 0 ? ["none"] : questions.map((q) => "- " + q)), "");
  return parts.join("\\n");
}
// A phase file in the shape winch reads (src/phase.ts); winch writes its block and its checks.
function phase(turn, serial) {
  const stop = (turn.stop ?? "none") + (turn.back ? "\\n\\nRoute: plan" : "");
  const result = turn.result ?? (turn.stop !== undefined || turn.back ? "status: stop" : "status: done");
  return ["# Phase " + env.WINCH_PHASE + ", attempt " + serial, "", result, "", "## Conditions", "", ...(turn.conditions ?? ["- part " + env.WINCH_PHASE + " is there — true → exit 0 → pass"]), "", "## Deviations", "", "none", "", "## For the next phase", "", "none", "", "## Stop", "", stop, ""].join("\\n");
}
// A plan review in the shape winch checks (src/plan-review.ts); winch writes its block.
function review(turn, serial) {
  const note = turn.same ? "" : "Reviewed in attempt " + serial + ".\\n\\n";
  const findings = turn.verdict === "request-changes"
    ? ["### F1. critical — Phase 1 cannot be checked", "", "Where: Phase 1", "What: the condition names no command.", "Why: the phase agent cannot decide it.", "Fix: name the command.", ""]
    : ["none", ""];
  return ["# Plan review", "", note + "Verdict: " + turn.verdict, "", "## Findings", "", ...findings].join("\\n");
}
const n = next(step);
const serial = next("all");
const turns = config.turns[step] ?? [];
const turn = turns[Math.min(n, turns.length - 1)];
const completeness = fs.existsSync(path.join(env.WINCH_INPUT_DIR ?? "", "completeness.txt"));
const checkFile = path.join(env.WINCH_INPUT_DIR ?? "", "review-check.txt");
const reviewCheck = fs.existsSync(checkFile) ? fs.readFileSync(checkFile, "utf8") : null;
const planReview = fs.existsSync(path.join(env.WINCH_ITEM_DIR ?? "", "plan-review.md"));
const checksFile = path.join(env.WINCH_INPUT_DIR ?? "", "checks.txt");
const checks = fs.existsSync(checksFile) ? fs.readFileSync(checksFile, "utf8") : null;
const patch = fs.existsSync(path.join(env.WINCH_INPUT_DIR ?? "", "failed-attempt.patch"));
const back = process.argv.join("\\n").split("\\n").find((line) => line.startsWith("Sent back by phase")) ?? null;
const phaseFile = env.WINCH_PHASE !== undefined && fs.existsSync(path.join(env.WINCH_ITEM_DIR ?? "", "phases", env.WINCH_PHASE + ".md"));
const answersFile = path.join(env.WINCH_ITEM_DIR ?? "", "answers.md");
const answers = fs.existsSync(answersFile) ? fs.readFileSync(answersFile, "utf8") : null;
fs.appendFileSync(config.log, JSON.stringify({ step, round: env.WINCH_ROUND ?? null, phase: env.WINCH_PHASE ?? null, completeness, reviewCheck, planReview, checks, patch, back, phaseFile, answers }) + "\\n");
if (turn === undefined) {
  process.stderr.write("no turn for " + step + "\\n");
  process.exit(3);
}
if (turn.hang) {
  setTimeout(() => {}, 120000);
} else if (turn.exit !== undefined) {
  process.exit(turn.exit);
} else {
  const dir = env.WINCH_ITEM_DIR;
  const file = path.join(dir, config.artifacts[step].replace("{phase}", env.WINCH_PHASE));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let text;
  if (step === "plan") text = plan(turn, serial);
  if (step === "plan-review") text = turn.review ?? review(turn, serial);
  if (turn.editPlan) fs.appendFileSync(path.join(dir, "plan.md"), "Changed by the reviewer.\\n");
  if (turn.forgeAnswers !== undefined) fs.writeFileSync(answersFile, turn.forgeAnswers);
  if (turn.lockBranch) {
    const { execFileSync } = require("node:child_process");
    const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const lock = execFileSync("git", ["rev-parse", "--git-path", "refs/heads/" + branch + ".lock"], { encoding: "utf8" }).trim();
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "");
  }
  if (turn.forgeAdmission) {
    const recordFile = path.join(dir, "execution-record.json");
    const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    const planSha256 = require("node:crypto").createHash("sha256").update(fs.readFileSync(path.join(dir, "plan.md"))).digest("hex");
    record.admission = { planSha256, way: "review", round: Number(env.WINCH_ROUND) };
    fs.writeFileSync(recordFile, JSON.stringify(record, null, 2) + "\\n");
  }
  if (step === "phase") {
    text = phase(turn, serial);
    // The phase's change: a file of its own, and the file the red check refuses.
    fs.writeFileSync("phase-" + env.WINCH_PHASE + ".txt", "attempt " + serial + "\\n");
    if (turn.red) fs.writeFileSync("red.txt", "red\\n");
    for (const name of turn.remove ?? []) fs.rmSync(name);
    for (const [name, content] of Object.entries(turn.files ?? {})) {
      fs.mkdirSync(path.dirname(name), { recursive: true });
      fs.writeFileSync(name, content);
    }
  }
  if (step === "review") text = turn.review ?? "verdict: " + turn.verdict + "\\nround: " + env.WINCH_ROUND + "\\nattempt: " + serial + "\\n";
  if (step === "fix") {
    const was = fs.readFileSync(file, "utf8");
    if (turn.same) text = was;
    else if (turn.decisions === undefined) text = was + "Decision: answered\\n";
    else {
      const lines = was.split("\\n");
      const last = {};
      let finding = null;
      lines.forEach((line, i) => {
        const heading = /^### F(\\d+)\\./.exec(line);
        if (heading !== null) finding = heading[1];
        else if (/^#/.test(line)) finding = null;
        else if (finding !== null && line.trim() !== "") last[finding] = i;
      });
      const out = [];
      lines.forEach((line, i) => {
        out.push(line);
        for (const [f, at] of Object.entries(last)) {
          if (at === i && turn.decisions[f] !== undefined) out.push("Decision: " + turn.decisions[f]);
        }
      });
      text = out.join("\\n");
    }
    if (turn.red) fs.writeFileSync("red.txt", "red\\n");
    for (const [name, content] of Object.entries(turn.files ?? {})) {
      fs.mkdirSync(path.dirname(name), { recursive: true });
      fs.writeFileSync(name, content);
    }
  }
  fs.writeFileSync(file, text);
  if (turn.writeThenHang) setTimeout(() => {}, 120000);
  else process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: turn.cost ?? 0.0123, usage: { input_tokens: 10, output_tokens: 5 } }) + "\\n");
}
`;
  const path = join(bin, "claude");
  writeFile(path, script);
  chmodSync(path, 0o755);
  return {
    bin,
    seen: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line))
        : [],
  };
}

/**
 * The facts the stand-in agent writes as `key: value` lines; a fix answers a review with a
 * `Decision:` line, the only lines of `review.md` it may change (#41).
 */
export function readFacts(content: Buffer): ArtifactFacts {
  const facts: ArtifactFacts = {};
  for (const line of content.toString("utf8").split("\n")) {
    if (line === "Decision: answered") facts.answered = true;
    const match = /^([a-z0-9-]+): (.*)$/.exec(line);
    if (match === null) continue;
    const [, key, value] = match as unknown as [string, string, string];
    if (
      key === "verdict" &&
      (value === "approve" || value === "request-changes")
    ) {
      facts.verdict = value;
    }
    if (key === "round") facts.round = Number(value);
    if (key === "plan-sha256") facts.planSha256 = value;
    if (key === "answered") facts.answered = value === "yes";
    if (key === "phases") facts.phases = Number(value);
  }
  return facts;
}

function standIn(step: string): StepDefinition {
  return {
    skill: "winch-plan",
    artifact: ARTIFACTS[step] as string,
    scope: "item",
    read: readFacts,
  };
}

/** The registered `plan`, `plan-review` and `phase`, and stand-in rows for `review` and `fix` in place of their registered ones. */
export const STAND_IN_STEPS: Record<string, StepDefinition> = {
  plan: STEPS.plan as StepDefinition,
  "plan-review": STEPS["plan-review"] as StepDefinition,
  phase: STEPS.phase as StepDefinition,
  review: standIn("review"),
  fix: { skill: "winch-plan", artifact: "review.md", scope: "item" },
};

/**
 * The registered steps without `review`: a winch without the step review. The tests written
 * before #45 registered it end their runs at review on this table; test/review.test.ts runs the
 * real STEPS from the action `pull-request` into the review.
 */
export const STEPS_BEFORE_REVIEW: Record<string, StepDefinition> =
  Object.fromEntries(
    Object.entries(STEPS).filter(([name]) => name !== "review"),
  ) as Record<string, StepDefinition>;

/**
 * winch's own actions, `take` and `pull-request` (#44); every action of the graph is built, so
 * none is played by a stand-in.
 */
export const STAND_IN_ACTIONS: Record<string, StationAction> = { ...ACTIONS };
