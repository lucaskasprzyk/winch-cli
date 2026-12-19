import { readFileSync } from "node:fs";
import { checkCompleteness, phaseCount, resultOf } from "./completeness.ts";
import type { AgentTool } from "./launch/contract.ts";
import { type PhaseStop, phaseFacts, phaseStop } from "./phase.ts";
import { parsePlanReview, planReviewFacts } from "./plan-review.ts";
import { checkFix, checkReview, openFindings, reviewFacts } from "./review.ts";
import { blockRound, checkRunRequest, REQUEST_FILE } from "./review-run.ts";

/** A review's verdict, as `winch run` branches on it. */
export type Verdict = "approve" | "request-changes";

/**
 * What `winch run` needs to know from a step's artifact as a commit on the item branch holds
 * it, to tell where the run is (docs/architecture.md, "Where the run is"). Each step that
 * registers itself gives the reader of its own file; a key the file does not say is left out.
 */
export interface ArtifactFacts {
  /** The verdict of a review (`plan-review.md`, `review.md`). */
  verdict?: Verdict;
  /** The round of the review loop the artifact belongs to. */
  round?: number;
  /** The SHA-256 of the `plan.md` a plan review reviewed, hex. */
  planSha256?: string;
  /** For `review.md`: whether it holds the fix's answer to its round's request for changes. */
  answered?: boolean;
  /** For `review.md`: the numbers of its findings that are `open` or `upheld`. */
  open?: number[];
  /** For `plan.md`: how many phases the plan has. */
  phases?: number;
  /** For `plan.md`: whether the completeness check calls it complete. */
  complete?: boolean;
  /** For `plan.md`: the open questions a person must answer, as written. */
  questions?: string[];
  /** For `plan.md`: each condition a person checks, as `phase <n>: <condition>`. */
  human?: string[];
  /** For `plan.md`: the finished phases it names under `## Phases to do again`. */
  redo?: number[];
  /** For `phases/<n>.md`: its result field or its `## Stop` keeps the phase from counting as done. */
  stop?: boolean;
  /** For `phases/<n>.md`: the stop sends the run back to `plan` (`Route: plan`). */
  back?: boolean;
  /** For `run-request.md`: the review asks for runs, and gives no verdict (#75). */
  asks?: boolean;
}

/**
 * A field of winch's block at the start of a step's file (`src/block.ts`; docs/architecture.md,
 * "winch's block in a step's file"): `plan-sha256` the SHA-256 of `plan.md` when the attempt
 * started, `round` the attempt's round, `profile` the profile it ran on, `phase` the attempt's
 * phase, `attempt` the attempt's number within its phase (1, then one more for each fix attempt
 * the record counts for the phase), `commit` the tip of the item branch when the attempt started
 * (what a code review reviewed).
 */
export type BlockField =
  | "commit"
  | "plan-sha256"
  | "round"
  | "profile"
  | "phase"
  | "attempt";

/** What a step needs, what it leaves behind, and what it is about. */
export interface StepDefinition {
  /** The name of the skill directory, `skills/<skill>/SKILL.md` in this repository. */
  skill: string;
  /**
   * The file, relative to the item folder, whose presence completes the step; `{phase}` stands
   * for the attempt's phase (`phases/{phase}.md`), since each phase writes a file of its own.
   */
  artifact: string;
  scope: "item";
  /**
   * Reads the facts `winch run` needs from the artifact, with the item's `requirements.md`
   * beside it (null when there is none); a step without one tells the run nothing beyond
   * whether its artifact is committed. `named` gives the findings a person's order names for a
   * code review round beyond the limit (#69), null for a round nobody ordered.
   */
  read?: (
    content: Buffer,
    requirements: Buffer | null,
    named?: (round: number) => readonly number[] | null,
  ) => ArtifactFacts;
  /**
   * True for an artifact the attempt leaves in the working tree without committing anything:
   * the code review commits nothing after an approve (#45). The run reads the attempt's facts
   * for its end, not the branch.
   */
  uncommitted?: (facts: ArtifactFacts) => boolean;
  /**
   * The failure causes of an attempt that are the agent's to repair: within a run such an
   * attempt is followed by another one, as many as `limits.fix-attempts` allows. Any other
   * failure stops the run. Empty when left out.
   */
  retry?: readonly string[];
  /**
   * The artifact is a plan: winch writes its `## Vision` and runs the completeness check on it
   * (`src/completeness.ts`), and hands the next attempt `completeness.txt`.
   */
  plan?: boolean;
  /**
   * The fields of winch's block, which winch writes at the start of the artifact after the agent
   * exits, over whatever the agent put there; an artifact without them carries no block.
   */
  block?: readonly BlockField[];
  /**
   * winch's check of the stamped artifact, given the artifact as the item branch held it when
   * the attempt started (null when it held none, or not as UTF-8 text): one sentence for each
   * rule it breaks, none when it passes. An artifact that breaks one is not committed and the
   * attempt fails with `invalid-review`; the next attempt gets `review-check.txt` with the
   * sentences. `round` is the attempt's round, for a file that does not carry winch's block
   * (one an interrupted attempt left); without it the round is read from the block. `named`: the
   * findings a person's order names for the attempt's round (#69), null when nobody ordered it.
   */
  check?: (
    stamped: string,
    committed: string | null,
    round?: number | null,
    named?: readonly number[] | null,
  ) => string[];
  /**
   * The step judges the committed plan: it starts only when the working tree's `plan.md` is the
   * one the item branch holds, and an approving artifact is the admission of that plan, which
   * winch writes into the record it commits with the artifact.
   */
  reviewsPlan?: boolean;
  /**
   * Each attempt writes the artifact anew: before the agent starts, winch removes the artifact,
   * committed or not (what an earlier round, an interrupted or refused attempt left, or anything
   * else put there), so nothing that stood there becomes the step's result; an attempt that
   * leaves none gets the committed one back. The stale rule never fires for such a step, and a
   * pending publishing's artifact is not kept for the agent to leave as it is.
   */
  fresh?: boolean;
  /**
   * The agent reads the committed artifact, the round before's, where it stands: before the
   * agent starts, winch removes whatever else stood at the artifact's path (an uncommitted
   * approve, an interrupted or refused attempt's file) and writes the one the item branch holds
   * there, or leaves the path empty when it holds none. The stale rule compares with that file.
   */
  previous?: boolean;
  /** The attempt gets `diff.patch`, the item's change from its base (`itemDiff()`, src/review.ts). */
  diff?: boolean;
  /**
   * What the attempt changed outside the step's boundary (the agent, or a check it ran that
   * writes files) is put back to what stood there before the attempt, so neither a commit nor
   * the next attempt holds it; the attempt still fails with `out-of-bounds`.
   */
  undoOutside?: boolean;
  /**
   * A completed attempt writes its round's advisory comment on the pull request, with the
   * verdict and the artifact's text (`advisoryContent()`, src/review.ts), also when the artifact
   * is left uncommitted; the record keeps its identifier by round.
   */
  advisory?: boolean;
  /**
   * On CI the agent gets no shell, whatever the step's row gives it locally, and, as what was run,
   * the result of the pull request's required checks for the commit the attempt judges, with the
   * end of the log of each that failed, as `required-checks.txt` (#67): no code of the change runs
   * in the job of a review that may count toward the merge.
   */
  hostChecks?: boolean;
  /**
   * On CI (with `hostChecks`) the agent may, once in a round, ask for commands to be run on the
   * head it judges instead of giving a verdict: it writes `run-request.md` (#75), which winch
   * commits as the attempt's result (`requestStep()`); the next attempt of the round gets the
   * output as `runs.txt`.
   */
  asks?: boolean;
  /**
   * winch reports the checks it ran after the agent in `## Checks by winch` at the end of the
   * artifact, dropping any section of that name the agent wrote (`src/phase.ts`).
   */
  checksReport?: boolean;
  /**
   * Reads the stamped artifact's stop: null lets the attempt count as done; a stop fails it
   * before the checks, commits nothing of its change, and sends the run to a person or back to
   * `plan` (`src/phase.ts`).
   */
  stop?: (stamped: string) => PhaseStop | null;
}

export const STEPS: Readonly<Record<string, StepDefinition>> = {
  plan: {
    skill: "winch-plan",
    artifact: "plan.md",
    scope: "item",
    plan: true,
    read: planFacts,
    retry: ["incomplete-plan"],
  },
  "plan-review": {
    skill: "winch-plan-review",
    artifact: "plan-review.md",
    scope: "item",
    read: planReviewFacts,
    retry: ["invalid-review"],
    block: ["plan-sha256", "round", "profile"],
    check: (stamped) => parsePlanReview(stamped).problems,
    reviewsPlan: true,
    fresh: true,
  },
  phase: {
    skill: "winch-phase",
    artifact: "phases/{phase}.md",
    scope: "item",
    read: phaseFacts,
    retry: ["checks-failed"],
    block: ["phase", "attempt", "plan-sha256", "profile"],
    fresh: true,
    checksReport: true,
    stop: phaseStop,
  },
  review: {
    skill: "winch-review",
    artifact: "review.md",
    scope: "item",
    read: (content, _requirements, named) => ({
      ...reviewFacts(content, named),
      open: openFindings(content),
    }),
    // An approve is not committed: a commit would dismiss the approval of the commit judged.
    uncommitted: (facts) => facts.verdict === "approve",
    retry: ["invalid-review"],
    block: ["commit", "round", "profile"],
    check: checkReview,
    previous: true,
    diff: true,
    undoOutside: true,
    advisory: true,
    hostChecks: true,
    asks: true,
  },
  fix: {
    skill: "winch-fix",
    // The fix answers in the review it fixes: it writes only the Decision: lines of the
    // committed review.md (STEP_RULES), which winch commits with the change.
    artifact: "review.md",
    scope: "item",
    // No reader of its own: the review's reader says whether the fix answered (`answered`). A
    // review.md left as it was answers nothing, so it is attempted again like a missing Decision:
    // (#46, answer 3).
    retry: ["checks-failed", "invalid-review", "stale-artifact"],
    check: (stamped, committed, _round, named) =>
      checkFix(stamped, committed, named ?? null),
    previous: true,
  },
};

/** What the run needs from a plan: the completeness check against the requirements, and the phases. */
function planFacts(
  content: Buffer,
  requirements: Buffer | null,
): ArtifactFacts {
  const plan = content.toString("utf8");
  const check = checkCompleteness(requirements?.toString("utf8") ?? "", plan);
  return {
    complete: resultOf(check) === "complete",
    questions: check.questions,
    human: check.human,
    redo: check.redo,
    phases: phaseCount(plan),
  };
}

/**
 * The step names a setup may give a profile under `steps`: the steps of `winch run`. Any other
 * name is a misspelling, which would leave the step on the default profile.
 */
export const STEP_NAMES: readonly string[] = [
  "plan",
  "plan-review",
  "phase",
  "review",
  "fix",
];

/** The step with its artifact named for this phase; the step as it is when it names none. */
export function artifactFor(
  step: StepDefinition,
  phase: number | undefined,
): StepDefinition {
  if (!step.artifact.includes("{phase}")) return step;
  if (phase === undefined) {
    throw new Error(`the artifact ${step.artifact} needs a phase`);
  }
  return {
    ...step,
    artifact: step.artifact.replaceAll("{phase}", String(phase)),
  };
}

export function stepDefinition(
  name: string,
  steps: Readonly<Record<string, StepDefinition>> = STEPS,
): StepDefinition | null {
  return Object.hasOwn(steps, name) ? (steps[name] ?? null) : null;
}

/** The files winch writes into an attempt's input directory, under these names. */
export const INPUT_FILES = [
  "setup.yaml",
  "lessons.md",
  "vision.md",
  "checks.txt",
  "failed-attempt.patch",
  "completeness.txt",
  "review-check.txt",
  "diff.patch",
  "required-checks.txt",
  "runs.txt",
  "fix-order.md",
  "comments.md",
] as const;
export type InputFile = (typeof INPUT_FILES)[number];

/**
 * The input files whose content the item that produces them hands to the attempt; winch reads
 * the other three from the default branch itself.
 */
export const HANDED_INPUTS = [
  "checks.txt",
  "failed-attempt.patch",
  "completeness.txt",
  "review-check.txt",
  "diff.patch",
  "required-checks.txt",
  "runs.txt",
  "fix-order.md",
  "comments.md",
] as const satisfies readonly InputFile[];
export type HandedInput = (typeof HANDED_INPUTS)[number];

/** What one step is told besides its skill and the item folder. */
export interface StepInputs {
  /** The input files the step gets, each only when there is one to give. */
  files: readonly InputFile[];
  /** Each attempt of the step works on one phase, handed over as `WINCH_PHASE`. */
  phase: boolean;
  /**
   * Each attempt of the step belongs to one review round, handed over as `WINCH_ROUND`;
   * `optional`: an attempt that answers a review's request for changes belongs to that review's
   * round, and one that answers none (the first plan) has no round.
   */
  round: boolean | "optional";
}

/**
 * One row per step, registered or not yet: a later item that registers a step in `STEPS` finds
 * its row here. The reviewers of the plan and of the code never get the vision: they judge
 * against the requirements and the plan.
 */
export const STEP_INPUTS: Readonly<Record<string, StepInputs>> = {
  plan: {
    files: ["setup.yaml", "lessons.md", "vision.md", "completeness.txt"],
    phase: false,
    round: "optional",
  },
  "plan-review": {
    files: ["setup.yaml", "lessons.md", "review-check.txt"],
    phase: false,
    round: true,
  },
  phase: {
    files: [
      "setup.yaml",
      "lessons.md",
      "vision.md",
      "checks.txt",
      "failed-attempt.patch",
    ],
    phase: true,
    round: false,
  },
  review: {
    // `required-checks.txt` on CI only (`StepDefinition.hostChecks`), `runs.txt` on CI only after
    // the round's runs were handed back (`StepDefinition.asks`).
    files: [
      "setup.yaml",
      "lessons.md",
      "review-check.txt",
      "diff.patch",
      "required-checks.txt",
      "runs.txt",
    ],
    phase: false,
    round: true,
  },
  fix: {
    files: [
      "setup.yaml",
      "lessons.md",
      "vision.md",
      "checks.txt",
      "failed-attempt.patch",
      "review-check.txt",
      // In a round a person ordered beyond the limit only (#69).
      "fix-order.md",
      "comments.md",
    ],
    phase: false,
    round: true,
  },
};

export function stepInputs(name: string): StepInputs | null {
  return Object.hasOwn(STEP_INPUTS, name) ? (STEP_INPUTS[name] ?? null) : null;
}

/**
 * The places no step may change, as prefixes of paths relative to the repository root;
 * `.winch/` holds every item's folder, and a step may change only the files its row names in its
 * own item's folder. A link that stands in a reserved place and points elsewhere is not followed.
 */
export const RESERVED_PLACES = [
  ".github/workflows/",
  ".claude/",
  ".codex/",
  ".agents/",
  ".winch/",
] as const;

/**
 * What a step's agent may use and change, whether winch runs the checks after it, and what
 * winch commits.
 */
export interface StepRules {
  /**
   * The kinds of tool the agent gets. With `shell` it may run each command of the setup's
   * `checks` exactly as written (`attemptTools()`); no other command is ever given to it.
   */
  tools: readonly AgentTool[];
  /**
   * The files of the item folder the agent may change, relative to it; `{phase}` stands for the
   * attempt's phase.
   */
  itemFiles: readonly string[];
  /** Files of the item folder of which the agent may change only the `Decision:` lines. */
  decisionLines: readonly string[];
  /** The agent may also change every file outside `.winch/` that no reserved place holds. */
  code: boolean;
  /** winch runs the setup's `checks` after the agent exits, and commits only when they pass. */
  checks: boolean;
  /**
   * What a completed attempt commits besides `requirements.md` and the record: the artifact
   * alone, or the whole change within the boundary, the artifact included.
   */
  commits: "artifact" | "change";
}

/**
 * One row per step, registered or not yet, beside `STEPS` and `STEP_INPUTS`: a later item that
 * registers a step finds its row here. What winch commits for a verdict is the step's own: a
 * plan review's `approve` adds the admission to the record it commits (`StepDefinition.reviewsPlan`),
 * and the code review's `approve` commits nothing (#45).
 */
export const STEP_RULES: Readonly<Record<string, StepRules>> = {
  plan: {
    tools: ["files"],
    itemFiles: ["plan.md"],
    decisionLines: [],
    code: false,
    checks: false,
    commits: "artifact",
  },
  "plan-review": {
    tools: ["files"],
    itemFiles: ["plan-review.md"],
    decisionLines: [],
    code: false,
    checks: false,
    commits: "artifact",
  },
  phase: {
    tools: ["files", "shell"],
    itemFiles: ["phases/{phase}.md"],
    decisionLines: [],
    code: true,
    checks: true,
    commits: "change",
  },
  review: {
    tools: ["files", "shell"],
    itemFiles: ["review.md"],
    decisionLines: [],
    code: false,
    checks: false,
    commits: "artifact",
  },
  fix: {
    tools: ["files", "shell"],
    itemFiles: [],
    decisionLines: ["review.md"],
    code: true,
    checks: true,
    commits: "change",
  },
};

export function stepRules(name: string): StepRules | null {
  return Object.hasOwn(STEP_RULES, name) ? (STEP_RULES[name] ?? null) : null;
}

/** The tools of one attempt, and the checks its agent cannot run. */
export interface AttemptTools {
  tools: AgentTool[];
  /** The commands the agent may run, each once, in the order of the setup's `checks`. */
  commands: string[];
  /** The checks of a step with `shell` that no rule can carry, each once with why. */
  withheld: { command: string; why: string }[];
}

/**
 * What the agent of an attempt gets: the tools of the step's row, and with `shell` each command
 * of `checks` the adapter can carry. A step that would be left without a command gets no shell:
 * a shell with no rule runs only what needs no approval, none of which is what winch runs to
 * judge the attempt.
 */
export function attemptTools(
  rules: StepRules,
  checks: readonly string[],
  commandRefusal: (command: string) => string | null,
): AttemptTools {
  if (!rules.tools.includes("shell")) {
    return { tools: [...rules.tools], commands: [], withheld: [] };
  }
  const commands: string[] = [];
  const withheld: { command: string; why: string }[] = [];
  for (const command of new Set(checks)) {
    const why = commandRefusal(command);
    if (why === null) commands.push(command);
    else withheld.push({ command, why });
  }
  return {
    tools: rules.tools.filter(
      (tool) => tool !== "shell" || commands.length > 0,
    ),
    commands,
    withheld,
  };
}

/** The step's rules with no shell: what the agent of a review on CI gets (`hostChecks`). */
export function withoutShell(rules: StepRules): StepRules {
  return { ...rules, tools: rules.tools.filter((tool) => tool !== "shell") };
}

/** The step's rules with `run-request.md` among its item files: a review on CI (`asks`). */
export function withRunRequest(rules: StepRules): StepRules {
  return { ...rules, itemFiles: [...rules.itemFiles, REQUEST_FILE] };
}

/**
 * The step an attempt becomes when its agent asked for runs (#75): `run-request.md` is its
 * artifact, stamped with the commit judged, the round and the profile, checked by
 * `checkRunRequest()` against the request the item branch holds, committed, and read as a request
 * with no verdict; nothing of it is left uncommitted, and no advisory comment is written.
 */
export function requestStep(step: StepDefinition): StepDefinition {
  return {
    skill: step.skill,
    artifact: REQUEST_FILE,
    scope: step.scope,
    read: (content) => {
      const round = blockRound(content.toString("utf8"));
      return round === null ? { asks: true } : { asks: true, round };
    },
    retry: step.retry ?? [],
    block: ["commit", "round", "profile"],
    check: (stamped, committed) => checkRunRequest(stamped, committed),
    ...(step.undoOutside === undefined
      ? {}
      : { undoOutside: step.undoOutside }),
  };
}

/**
 * The line winch prints for a check the agent of an attempt cannot run, without the prefix of
 * the command that prints it: `winch step` and the skill trial say the same.
 */
export function withheldCheckLine(
  rules: StepRules,
  withheld: { command: string; why: string },
): string {
  const after = rules.checks ? "; winch runs it itself after the agent" : "";
  return `the agent of this attempt cannot run the check ${JSON.stringify(withheld.command)}: ${withheld.why}${after}`;
}

// scripts/build.ts replaces this name with the text of every skill, because the released
// program is one file and the package ships no skill files beside it.
declare const __WINCH_SKILLS__: Record<string, string> | undefined;

/** The text of a skill: the copy built into the bundle, or the file next to the sources. */
export function skillText(skill: string): string {
  if (typeof __WINCH_SKILLS__ !== "undefined") {
    const text = __WINCH_SKILLS__[skill];
    if (text === undefined) throw new Error(`no skill ${skill} in this build`);
    return text;
  }
  return readFileSync(
    new URL(`../skills/${skill}/SKILL.md`, import.meta.url),
    "utf8",
  );
}
