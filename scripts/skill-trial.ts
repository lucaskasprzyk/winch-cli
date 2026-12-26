// Tries one step's skill against its fixtures with a real model, outside `npm run check`:
//
//   node scripts/skill-trial.ts <skill> --runs <n> --model <model> [--effort <effort>] [--fixture <name>] [--keep]
//
// A fixture is a folder under scripts/skill-trials/<skill>/ that stands for an item at the
// moment the step starts: `requirements.md` and the other files of the item folder the step
// finds (a `plan.md` for a plan review, a `plan-review.md` for a plan written again, `phases/`
// for a code review), under `repo/` the repository files the item is about (the default
// branch), under an optional `change/` the item's change, which the trial commits on the item
// branch over `repo/` together with the item folder (the change a code review reviews in
// `diff.patch`), and in an optional `setup-keys.yaml` keys of the setup beyond the trial's
// profile (such as `checks`), which the agent reads in its `setup.yaml`. A code review fixture with
// `host/checks.json` (each required check: `name`, `conclusion`, `link` and, for a failed one,
// `log`) is tried as on CI (#67): no shell, and `required-checks.txt` built from those checks by
// winch's own code as the code host would report them. Such a run may ask for runs as on CI (#75):
// when the first attempt leaves `run-request.md`, the trial stamps and checks it as winch does,
// commits it, runs it in a clone of the item branch with `winch reproduce` (in an environment
// without the variables it refuses), commits its output as `run-result.md` after the check
// `winch hand-back` makes, and starts the second attempt of round 1 with `runs.txt`; it prints
// each run with how it ended and which finding's evidence names it. Each run copies it into
// a fresh temporary repository with a bare remote, starts the step's skill through the launch
// adapter as `winch step` does (the same lockdown, prompt, variables and input directory), and
// judges the result with the code `winch step` uses: for a step whose file carries winch's block
// (every step but `plan` and `fix`), winch's check of the stamped file and then the write
// boundary, so a run both invalid and out of bounds shows the check's cause where `winch step`
// shows `out-of-bounds`; for a step that runs the setup's checks (`phase`, of phase 1; `fix`, of
// round 1) a run of the checks after the agent. For a fix it also runs the checks with only the
// tests the fix changed, which must be red: the trial shows that the tests reproduce what the fix
// repairs. The trial of `plan` judges no boundary.
// It never reads or writes a tracker and never pushes; it commits only in its temporary repository. The account is this
// machine's subscription login; there is no default model. Docs: docs/testing.md, "Skill
// trials".

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requiredChecksText } from "../src/binding.ts";
import { readBlock, stampBlock } from "../src/block.ts";
import {
  type BoundaryAt,
  decisionsOnly,
  outOfBounds,
} from "../src/boundary.ts";
import { changedSince, forBoundary, listChanges } from "../src/change.ts";
import { startFailure } from "../src/check.ts";
import { checksEnv, runChecks } from "../src/checks.ts";
import { resultOf } from "../src/completeness.ts";
import { type Env, gitOrFail } from "../src/git.ts";
import { type Check, type CodeHost, logEnd } from "../src/host/contract.ts";
import {
  gatherInputs,
  inputLines,
  TemporaryDirs,
  writeInputDir,
} from "../src/inputs.ts";
import { defaultLaunchers } from "../src/launch/adapters.ts";
import type { LaunchAdapter } from "../src/launch/contract.ts";
import { checksFailure } from "../src/phase.ts";
import { itemDiff, parseReview, readAnswer } from "../src/review.ts";
import {
  checkRunRequest,
  credentialVariables,
  type NotDone,
  notDoneText,
  parseRunRequest,
  REQUEST_FILE,
  RESULT_FILE,
  reproduce,
  resultProblems,
  sha256Hex,
} from "../src/review-run.ts";
import { loadSetupFromRemote, type Profile, SETUP_PATH } from "../src/setup.ts";
import {
  type AttemptPrompt,
  agentVars,
  fingerprintOf,
  judge,
  judgePlan,
  judgeStamped,
  REQUIREMENTS_FILE,
  readArtifact,
  skillCopy,
  snapshot,
  stepPrompt,
} from "../src/step.ts";
import {
  artifactFor,
  attemptTools,
  STEPS,
  skillText,
  stepInputs,
  stepRules,
  withheldCheckLine,
  withoutShell,
  withRunRequest,
} from "../src/steps.ts";

export const USAGE =
  "usage: node scripts/skill-trial.ts <skill> --runs <n> --model <model> [--effort <effort>] [--fixture <name>] [--keep]";

export interface TrialOptions {
  skill: string;
  runs: number;
  model: string;
  effort: string | null;
  /** Keeps each run's temporary repository and prints where it is. */
  keep: boolean;
  /** Runs only the fixture folder of this name; absent, every fixture runs. */
  fixture?: string;
}

/** The options from the command line, or the reason they are not usable. */
export function parseTrialArgs(
  args: readonly string[],
): TrialOptions | { error: string } {
  let skill: string | null = null;
  let runs: number | null = null;
  let model: string | null = null;
  let effort: string | null = null;
  let keep = false;
  let fixture: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const value = () => {
      const next = args[index + 1];
      index += 1;
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`${arg} needs a value`);
      }
      return next;
    };
    try {
      if (arg === "--runs") {
        const text = value();
        if (!/^[1-9]\d*$/.test(text)) {
          return { error: `--runs needs a whole number from 1, got ${text}` };
        }
        runs = Number(text);
      } else if (arg === "--model") model = value();
      else if (arg === "--effort") effort = value();
      else if (arg === "--fixture") {
        if (fixture !== null) return { error: "--fixture is given twice" };
        fixture = value();
      } else if (arg === "--keep") keep = true;
      else if (arg.startsWith("-")) return { error: `unknown option ${arg}` };
      else if (skill === null) skill = arg;
      else return { error: `unexpected argument ${arg}` };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }
  if (skill === null) return { error: "no skill named" };
  if (runs === null) return { error: "--runs is required" };
  if (model === null)
    return { error: "--model is required: there is no default model" };
  return {
    skill,
    runs,
    model,
    effort,
    keep,
    ...(fixture === null ? {} : { fixture }),
  };
}

export interface TrialIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface TrialContext {
  /** The folder that holds one folder per fixture. */
  fixturesDir: string;
  /** The environment the agent's variables are picked from; `PATH` finds `claude`. */
  env: Env;
  launchers?: Readonly<Record<string, LaunchAdapter>>;
}

/** The result of each run by fixture, in the order the fixtures and runs ran. */
export type TrialResults = Map<string, string[]>;

/**
 * Runs every fixture `runs` times, one run at a time, and prints each run and then, per
 * fixture, how many runs ended in each result: `complete`, `incomplete` or `open-question` for
 * a plan that passed the artifact checks, the verdict for a review that passed winch's check
 * (for a code review with what it ran and the evidence of each finding that asks for changes);
 * for a phase `stop` (a well-formed `status: stop` that asks a person), `back-to-plan` (one that
 * says `Route: plan`), `malformed` (no result winch can count, which stops `winch run` for a person
 * too), or, with a well-formed `status: done`, `green` when the change lies within the boundary and
 * winch's run of the checks is green; for a fix the checks' result, whether the tests it changed are red without its
 * code, and the answer to each critical finding (`judgeFix()`); else the failure cause `winch step`
 * would record.
 */
export async function runTrials(
  options: TrialOptions,
  context: TrialContext,
  io: TrialIo,
): Promise<TrialResults> {
  const stepName = Object.keys(STEPS).find(
    (name) => STEPS[name]?.skill === options.skill,
  );
  const step = stepName === undefined ? undefined : STEPS[stepName];
  const row = stepName === undefined ? null : stepInputs(stepName);
  const rules = stepName === undefined ? null : stepRules(stepName);
  if (
    stepName === undefined ||
    step === undefined ||
    row === null ||
    rules === null
  ) {
    throw new Error(`no registered step uses the skill ${options.skill}`);
  }
  const allFixtures = readdirSync(context.fixturesDir)
    .filter((name) => statSync(join(context.fixturesDir, name)).isDirectory())
    .sort();
  if (allFixtures.length === 0) {
    throw new Error(`${context.fixturesDir} holds no fixture`);
  }
  // The name is compared with the folder names and never joined into a path before this check.
  if (options.fixture !== undefined && !allFixtures.includes(options.fixture)) {
    throw new Error(
      `--fixture: ${options.skill} has no fixture ${options.fixture}; it has ${allFixtures.join(", ")}`,
    );
  }
  const fixtures =
    options.fixture === undefined
      ? allFixtures
      : allFixtures.filter((name) => name === options.fixture);
  const profile: Profile = {
    provider: "claude",
    model: options.model,
    effort: options.effort,
    account: { kind: "subscription" },
  };
  const launcher = (context.launchers ?? defaultLaunchers()).claude;
  if (launcher === undefined) throw new Error("no launch adapter for claude");
  const refused = startFailure(
    launcher,
    "claude",
    profile.account,
    "local",
    context.env,
    process.platform,
  );
  if (refused !== null) throw new Error(`the agent cannot start: ${refused}`);
  const gitEnv = trialGitEnv(context.env);
  // A step whose artifact is a phase's file is tried on the first phase of the fixture's plan.
  const phase = step.artifact.includes("{phase}") ? 1 : null;

  const results: TrialResults = new Map();
  for (const fixture of fixtures) {
    const source = join(context.fixturesDir, fixture);
    const requirements = readFileSync(join(source, REQUIREMENTS_FILE));
    const itemFiles = readdirSync(source).filter(
      (name) =>
        name !== "setup-keys.yaml" && statSync(join(source, name)).isFile(),
    );
    const hasPhases = existsSync(join(source, "phases"));
    // A fix of a round a person ordered (#69): `input/` holds the order and the comments winch
    // hands to the fix, and the judge holds the fix to the findings the order names.
    const ordered = orderOf(source);
    const hasChange = existsSync(join(source, "change"));
    const hostChecks =
      step.hostChecks === true &&
      existsSync(join(source, "host", "checks.json"))
        ? fixtureChecks(join(source, "host", "checks.json"))
        : null;
    const ref =
      /^- Item: (\S+)$/m.exec(requirements.toString("utf8"))?.[1] ?? "1";
    const ran: string[] = [];
    results.set(fixture, ran);
    for (let run = 1; run <= options.runs; run += 1) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "winch-trial-")));
      const dirs = new TemporaryDirs();
      try {
        const work = trialRepository(root, source, profile, gitEnv);
        const loaded = loadSetupFromRemote(work, { env: gitEnv });
        const itemDir = `.winch/items/${ref}-${fixture}`;
        mkdirSync(join(work, itemDir), { recursive: true });
        for (const name of itemFiles) {
          cpSync(join(source, name), join(work, itemDir, name));
        }
        if (hasPhases) {
          cpSync(join(source, "phases"), join(work, itemDir, "phases"), {
            recursive: true,
          });
        }
        const branch = `winch/${ref}-${fixture}`;
        if (hasChange) {
          // The item branch as the step finds it: the change and the item folder committed.
          const git = (...args: string[]) =>
            gitOrFail(work, args, `git ${args[0]} failed in ${work}`, gitEnv);
          git("switch", "--quiet", "-c", branch);
          cpSync(join(source, "change"), work, { recursive: true });
          git("add", "--all");
          git("commit", "--quiet", "-m", "The item's change");
        }
        const round = trialRound(row.round, join(work, itemDir));
        // A review on CI may ask for runs once in its round, as `winch step` lets it there.
        const mayAsk = hostChecks !== null && step.asks === true;
        let start = gitOrFail(
          work,
          ["rev-parse", "HEAD"],
          "no HEAD",
          gitEnv,
        ).trim();
        const handedAt = async (tip: string) => ({
          ...(ordered?.files ?? {}),
          ...(hostChecks === null
            ? {}
            : {
                "required-checks.txt": await requiredChecksText(
                  fixtureHost(hostChecks),
                  TRIAL_PULL_REQUEST,
                  tip,
                ),
              }),
          ...(step.diff
            ? {
                "diff.patch": itemDiff(
                  work,
                  {
                    defaultRef: loaded.ref,
                    defaultCommit: loaded.commit,
                    branch: hasChange ? branch : "main",
                    tip,
                    itemDir,
                    item: ref,
                  },
                  gitEnv,
                ),
              }
            : {}),
        });
        const inputs = gatherInputs(
          stepName,
          row,
          work,
          loaded,
          await handedAt(start),
          gitEnv,
        );
        const { skillDir, skillFile } = skillCopy(
          dirs,
          step.skill,
          skillText(step.skill),
        );
        const { inputDir, written } = writeInputDir(dirs, inputs.files);
        const attemptRules =
          hostChecks === null
            ? rules
            : mayAsk
              ? withRunRequest(withoutShell(rules))
              : withoutShell(rules);
        const tools = attemptTools(
          attemptRules,
          loaded.setup.checks,
          (command) => launcher.commandRefusal(command),
        );
        for (const withheld of tools.withheld) {
          io.stderr(`skill-trial: ${withheldCheckLine(rules, withheld)}\n`);
        }
        const told: AttemptPrompt = {
          stepName,
          step,
          itemRef: ref,
          repoDir: work,
          itemDir,
          skillFile,
          inputDir,
          inputLines: inputLines(inputDir, written, inputs.missing),
          phase,
          round,
          commands: tools.commands,
          withheld: tools.withheld.map(({ command }) => command),
          checksAfter: rules.checks,
          hostChecks: hostChecks !== null,
          ...(mayAsk ? { asks: "open" as const } : {}),
        };
        const artifact = `${itemDir}/${artifactFor(step, phase ?? undefined).artifact}`;
        let changedBefore = listChanges(work, start, gitEnv);
        const fingerprint = fingerprintOf(step);
        let before = snapshot(join(work, artifact), fingerprint, null);
        const committed = existsSync(join(work, artifact))
          ? readFileSync(join(work, artifact), "utf8")
          : null;
        const plan = existsSync(join(work, itemDir, "plan.md"))
          ? createHash("sha256")
              .update(readFileSync(join(work, itemDir, "plan.md")))
              .digest("hex")
          : null;
        const started = Date.now();
        const launch = (prompt: AttemptPrompt, dir: string) =>
          launcher.launch({
            cwd: work,
            prompt: stepPrompt(prompt),
            profile,
            tools: tools.tools,
            commands: tools.commands,
            readDirs: [skillDir, dir],
            vars: agentVars(prompt),
            env: context.env,
          });
        let result = await launch(told, inputDir);
        let costUsd = result.reportedCostUsd;
        let verdict = judge(result, work, artifact, before, fingerprint);
        /** The runs the review asked for, when it asked (#75). */
        let asked: AskedRuns | null = null;
        /** A request that broke winch's rules, which `winch step` would not count. */
        let refusedRequest: string[] = [];
        const requestPath = join(work, itemDir, REQUEST_FILE);
        if (
          mayAsk &&
          !AGENT_FAILURES.includes(verdict.cause ?? "") &&
          existsSync(requestPath)
        ) {
          // An attempt that asked is judged on its boundary before its request is taken.
          const outside = outOfBounds(
            changedSince(
              changedBefore,
              listChanges(work, start, gitEnv),
              work,
            ).map(forBoundary),
            { rules: attemptRules, itemDir, phase },
            () => "the trial does not compare Decision: lines",
          ).map(({ path, why }) => `${path}: ${why}`);
          const ran =
            outside.length > 0
              ? { outside }
              : await trialRuns({
                  root,
                  work,
                  itemDir,
                  artifact,
                  ref,
                  start,
                  round: round ?? 1,
                  env: gitEnv,
                });
          if ("outside" in ran) {
            verdict = { cause: "out-of-bounds", detail: outside.join("\n") };
          } else if ("problems" in ran) refusedRequest = ran.problems;
          else {
            asked = ran;
            start = ran.tip;
            const again = gatherInputs(
              stepName,
              row,
              work,
              loaded,
              { ...(await handedAt(start)), "runs.txt": ran.result },
              gitEnv,
            );
            const second = writeInputDir(dirs, again.files);
            changedBefore = listChanges(work, start, gitEnv);
            before = snapshot(join(work, artifact), fingerprint, null);
            result = await launch(
              {
                ...told,
                inputDir: second.inputDir,
                inputLines: inputLines(
                  second.inputDir,
                  second.written,
                  again.missing,
                ),
                asks: "used",
              },
              second.inputDir,
            );
            costUsd =
              costUsd === null || result.reportedCostUsd === null
                ? null
                : costUsd + result.reportedCostUsd;
            verdict = judge(result, work, artifact, before, fingerprint);
            // A second request in the round is one winch refuses.
            const left = existsSync(requestPath)
              ? readFileSync(requestPath, "utf8")
              : null;
            if (left !== null && left !== ran.request) {
              refusedRequest = checkRunRequest(
                stampRequest(left, start, round ?? 1),
                ran.request,
              );
            }
          }
        }
        if (refusedRequest.length > 0) {
          verdict = {
            cause: "invalid-review",
            detail: refusedRequest
              .map((problem) => `${REQUEST_FILE}: ${problem}`)
              .join("\n"),
          };
        }
        /** For a phase that counts as done, how it proves the conditions shown by reading. */
        let proofs: string[] = [];
        let outcome: string = verdict.cause ?? "completed";
        if (verdict.cause === null && step.block !== undefined) {
          const read = readArtifact(work, artifact, before, fingerprint);
          if (read.content === null) {
            verdict = read.verdict;
            outcome = verdict.cause ?? "completed";
          } else {
            const fields = step.block.map((field): [string, string] => [
              field,
              field === "round"
                ? String(round)
                : field === "phase"
                  ? String(phase)
                  : field === "attempt"
                    ? "1"
                    : field === "profile"
                      ? '"trial"'
                      : field === "commit"
                        ? start
                        : String(plan),
            ]);
            const judged = judgeStamped(
              step,
              read.content,
              fields,
              artifact,
              committed,
            );
            verdict = judged.verdict;
            const facts =
              judged.bytes === null || step.read === undefined
                ? null
                : step.read(judged.bytes, requirements);
            outcome = verdict.cause ?? facts?.verdict ?? "no-verdict";
            const stopped =
              judged.bytes === null || step.stop === undefined
                ? null
                : step.stop(judged.bytes.toString("utf8"));
            // In winch step's order: the boundary, then the stop, then the checks.
            const outside =
              verdict.cause === null
                ? outOfBounds(
                    changedSince(
                      changedBefore,
                      listChanges(work, start, gitEnv),
                      work,
                    ).map(forBoundary),
                    { rules: attemptRules, itemDir, phase },
                    () => "the trial does not compare Decision: lines",
                  ).map(({ path, why }) => `${path}: ${why}`)
                : [];
            if (outside.length > 0) {
              outcome = "out-of-bounds";
              verdict = { cause: "out-of-bounds", detail: outside.join("\n") };
            } else if (
              verdict.cause === null &&
              step.diff &&
              judged.bytes !== null
            ) {
              proofs = [
                ...(hostChecks === null
                  ? []
                  : [
                      `tools: ${tools.tools.join(", ")}; no shell, as on CI; required-checks.txt: ${hostChecks.map((check) => `${check.name} ${check.conclusion}`).join(", ")}`,
                    ]),
                ...(mayAsk
                  ? asked === null
                    ? ["runs: none asked"]
                    : asked.lines
                  : []),
                ...reviewProofs(
                  judged.bytes.toString("utf8"),
                  hostChecks === null
                    ? loaded.setup.checks
                    : hostChecks.map((check) => check.name),
                  asked?.commands ?? [],
                ),
              ];
            } else if (verdict.cause === null && stopped !== null) {
              outcome = stopped.malformed
                ? "malformed"
                : stopped.back
                  ? "back-to-plan"
                  : "stop";
              verdict = { cause: null, detail: stopped.why };
            } else if (verdict.cause === null && rules.checks) {
              if (judged.bytes !== null && phase !== null) {
                proofs = readingProofs(
                  readFileSync(join(work, itemDir, "plan.md"), "utf8"),
                  judged.bytes.toString("utf8"),
                  phase,
                  (path) => {
                    try {
                      return readFileSync(join(work, path), "utf8");
                    } catch {
                      return null;
                    }
                  },
                );
              }
              const agentLeft = listChanges(work, start, gitEnv);
              const checked = await runChecks({
                commands: loaded.setup.checks,
                cwd: work,
                env: checksEnv(context.env, loaded.setup),
                limitMs: loaded.setup.limits.checkSeconds * 1000,
              });
              // Checks may only read, as in winch step: a path that is not ignored and that a
              // check added, changed or removed makes them red.
              const changedByChecks = changedSince(
                agentLeft,
                listChanges(work, start, gitEnv),
                work,
              ).map((c) => c.path);
              const red = checked.runs.find(
                (r) => r.exitCode !== 0 || r.timedOut,
              );
              outcome =
                red !== undefined && checksFailure(red) === "environment"
                  ? "checks-environment"
                  : red !== undefined || changedByChecks.length > 0
                    ? "checks-failed"
                    : "green";
              verdict = {
                cause: null,
                detail: checked.runs
                  .map(
                    (r) =>
                      `check ${r.command}: ${r.timedOut ? "time limit" : r.exitCode === null ? (r.startError ?? r.signal ?? "signal") : `exit ${r.exitCode}`}`,
                  )
                  .join("\n"),
              };
              if (red !== undefined) {
                verdict.detail += `\n${red.output.toString("utf8").trimEnd().split("\n").slice(-10).join("\n")}`;
              }
              if (changedByChecks.length > 0) {
                verdict.detail += `\nthe checks changed ${changedByChecks.map((path) => JSON.stringify(path)).join(", ")}, and checks may only read`;
              }
            }
          }
        } else if (
          verdict.cause === null &&
          step.check !== undefined &&
          rules.code
        ) {
          const judged = await judgeFix({
            work,
            artifact,
            itemDir,
            start,
            committed,
            changedBefore,
            before,
            fingerprint,
            checks: loaded.setup.checks,
            checksEnv: checksEnv(context.env, loaded.setup),
            limitMs: loaded.setup.limits.checkSeconds * 1000,
            check: (stamped, committed) =>
              step.check?.(stamped, committed, null, ordered?.named ?? null) ??
              [],
            named: ordered?.named ?? null,
            at: { rules, itemDir, phase },
            env: gitEnv,
          });
          outcome = judged.outcome;
          verdict = { cause: null, detail: judged.detail.join("\n") };
          proofs = judged.proofs;
        } else if (verdict.cause === null && step.plan) {
          const read = readArtifact(work, artifact, before, fingerprint);
          const vision = written.some((file) => file.name === "vision.md")
            ? loaded.setup.paths.vision
            : null;
          if (read.content === null) {
            verdict = read.verdict;
            outcome = verdict.cause ?? "completed";
          } else {
            const judged = judgePlan(
              requirements,
              read.content,
              vision,
              artifact,
            );
            verdict = judged.verdict;
            outcome =
              judged.check === null
                ? (verdict.cause ?? "completed")
                : resultOf(judged.check);
          }
        }
        ran.push(outcome);
        const seconds = Math.round((Date.now() - started) / 1000);
        const cost = costUsd === null ? "cost unknown" : `$${costUsd}`;
        io.stdout(
          `${fixture} run ${run}/${options.runs}: ${outcome} (${seconds} s, ${cost})\n`,
        );
        const detail =
          verdict.detail.trim() === ""
            ? []
            : verdict.detail.trimEnd().split("\n");
        const tail =
          verdict.cause !== null &&
          verdict.cause !== "incomplete-plan" &&
          verdict.cause !== "invalid-review"
            ? result.stderrTail.trim().split("\n").slice(-10)
            : [];
        for (const line of [...detail, ...tail]) {
          if (line !== "") io.stdout(`    ${line}\n`);
        }
        for (const line of proofs) io.stdout(`    ${line}\n`);
        if (options.keep) io.stdout(`    kept: ${work}\n`);
      } catch (error) {
        ran.push("trial-error");
        io.stdout(
          `${fixture} run ${run}/${options.runs}: trial-error: ${(error as Error).message}\n`,
        );
      } finally {
        for (const problem of dirs.removeAll()) io.stderr(`${problem}\n`);
        if (!options.keep) rmSync(root, { recursive: true, force: true });
      }
    }
  }
  io.stdout(`\n${summary(options, results)}`);
  return results;
}

/**
 * What a code review shows of its work: each line of `## Ran`, and for each critical finding
 * that asks for changes (`open` or `upheld`) its title, its `Evidence:` and whether that is a
 * reproduction: a command of the setup's checks that the evidence names and `## Ran` lists, or on
 * CI a run the review asked for (`runs`, #75) that the evidence names, by its command or as
 * `run <n>`, and `## Ran` lists. winch does not judge evidence; the trial prints this so that its
 * output shows how the review proves a finding.
 */
export function reviewProofs(
  text: string,
  checks: readonly string[],
  runs: readonly string[] = [],
): string[] {
  const lines = text.split("\n");
  /** The lines of a level-2 section, up to the next heading of level 1 or 2. */
  const section = (title: string): string[] => {
    const start = lines.findIndex(
      (line) => line.replace(/[ \t]+$/, "").toLowerCase() === `## ${title}`,
    );
    if (start === -1) return [];
    const end = lines.findIndex(
      (line, index) => index > start && /^#{1,2}[ \t]/.test(line),
    );
    return lines.slice(start + 1, end === -1 ? undefined : end);
  };
  const ran = section("ran").filter((line) => line.trim() !== "");
  const out = ran.map((line) => `ran: ${line.trim()}`);
  const findings = section("findings");
  for (const finding of parseReview(text).findings) {
    if (
      finding.level !== "critical" ||
      (finding.status !== "open" && finding.status !== "upheld")
    ) {
      continue;
    }
    const heading = `### F${finding.number}.`;
    const at = findings.findIndex((line) => line.startsWith(heading));
    const body: string[] = [];
    for (const line of findings.slice(at + 1)) {
      if (/^#{1,3}[ \t]/.test(line)) break;
      body.push(line);
    }
    const part = /^\s*(?:[-*+]\s+)?(evidence|fix|where|what)\s*:/i;
    const partOf = (name: string) => {
      const from = body.findIndex(
        (line) => part.exec(line)?.[1]?.toLowerCase() === name,
      );
      const to = body.findIndex(
        (line, index) => index > from && part.test(line),
      );
      return from === -1
        ? ""
        : body
            .slice(from, to === -1 ? undefined : to)
            .join(" ")
            .replace(/\s+/g, " ")
            .replace(part, "")
            .trim();
    };
    const where = partOf("where");
    const evidence = partOf("evidence");
    const shown = checks.filter(
      (command) =>
        evidence.includes(command) &&
        ran.some((line) => line.includes(command)),
    );
    for (const [index, command] of runs.entries()) {
      const named = new RegExp(`\\brun ${index + 1}\\b`, "i");
      const names = (line: string) =>
        line.includes(command) || named.test(line);
      if (names(evidence) && ran.some(names)) {
        shown.push(`run ${index + 1} (${command})`);
      }
    }
    out.push(
      `F${finding.number} critical (${finding.status}): ${finding.title}`,
      `  where: ${where === "" ? "(none)" : where}`,
      `  evidence: ${evidence === "" ? "(none)" : evidence}`,
      shown.length > 0
        ? `  reproduction: ${shown.join(", ")}, listed under ## Ran`
        : "  reproduction: none; the evidence names no command that ## Ran lists",
    );
  }
  return out;
}

/** The causes of an attempt whose agent did not end well: what it left is not read. */
const AGENT_FAILURES = ["launch-failed", "agent-exit", "agent-error"];

/** A request as winch stamps it for the trial's attempt. */
function stampRequest(text: string, commit: string, round: number): string {
  return stampBlock(text, [
    ["commit", commit],
    ["round", String(round)],
    ["profile", '"trial"'],
  ]);
}

/** The runs a review on CI asked for, as the trial ran them and handed them back (#75). */
interface AskedRuns {
  /** The request as committed. */
  request: string;
  /** `run-result.md` as committed, which the next attempt gets as `runs.txt`. */
  result: Buffer;
  /** The commit that holds both, where the next attempt starts. */
  tip: string;
  /** The command of each run, in order. */
  commands: string[];
  /** What the trial prints of them. */
  lines: string[];
}

/**
 * The request the first attempt left, taken as winch takes it: stamped and checked
 * (`checkRunRequest()`; its problems when it fails), the review.md of that attempt put back, and
 * committed on the item branch; then run with `winch reproduce` in a clone of that commit, in
 * the trial's environment without the variables `winch reproduce` refuses, and its output checked
 * as `winch hand-back` checks it and committed as `run-result.md`; a refusal or an output that
 * fails the check is handed back as runs that did not happen, as on CI.
 */
async function trialRuns(a: {
  root: string;
  work: string;
  itemDir: string;
  artifact: string;
  ref: string;
  start: string;
  round: number;
  env: Env;
}): Promise<AskedRuns | { problems: string[] }> {
  const git = (cwd: string, ...args: string[]) =>
    gitOrFail(cwd, args, `git ${args[0]} failed in ${cwd}`, a.env);
  const path = `${a.itemDir}/${REQUEST_FILE}`;
  const request = stampRequest(
    readFileSync(join(a.work, path), "utf8"),
    a.start,
    a.round,
  );
  const problems = checkRunRequest(request, null);
  if (problems.length > 0) return { problems };
  const commands = (parseRunRequest(request).request?.runs ?? []).map(
    (run) => run.command,
  );
  // What the attempt left as its review is no verdict: back as the start commit holds it.
  const kept = spawnSync(
    "git",
    ["cat-file", "-e", `${a.start}:${a.artifact}`],
    {
      cwd: a.work,
      env: a.env,
    },
  );
  if (kept.status === 0) git(a.work, "checkout", a.start, "--", a.artifact);
  else rmSync(join(a.work, a.artifact), { force: true });
  writeFileSync(join(a.work, path), request);
  git(a.work, "add", "--", path);
  git(
    a.work,
    "commit",
    "--quiet",
    "-m",
    `Ask for runs in review round ${a.round} of item ${a.ref}`,
  );

  const clone = join(a.root, "reproduce");
  git(a.root, "clone", "--quiet", a.work, clone);
  const refused = new Set(credentialVariables(a.env));
  const env = Object.fromEntries(
    Object.entries(a.env).filter(([name]) => !refused.has(name)),
  );
  const told: string[] = [];
  const output = join(a.root, "runs-output.md");
  const code = await reproduce(
    a.ref,
    output,
    {
      stdout: (text) => told.push(text),
      stderr: (text) => told.push(text),
    },
    { cwd: clone, env },
  );
  const requestBytes = Buffer.from(request);
  const notDone = (reason: NotDone) =>
    Buffer.from(
      notDoneText({
        round: a.round,
        requestSha256: sha256Hex(requestBytes),
        reason,
      }),
    );
  let result: Buffer;
  if (code !== 0 || !existsSync(output)) result = notDone("failure");
  else {
    const written = readFileSync(output);
    result =
      resultProblems(written, requestBytes).length > 0
        ? notDone("invalid-output")
        : written;
  }
  writeFileSync(join(a.work, a.itemDir, RESULT_FILE), result);
  git(a.work, "add", "--", `${a.itemDir}/${RESULT_FILE}`);
  git(
    a.work,
    "commit",
    "--quiet",
    "-m",
    `Hand back the runs of review round ${a.round} of item ${a.ref}`,
  );
  const tip = git(a.work, "rev-parse", "HEAD").trim();
  return {
    request,
    result,
    tip,
    commands,
    lines: [
      `runs asked in attempt 1: ${commands.length}`,
      ...told
        .join("")
        .trimEnd()
        .split("\n")
        // The summary line names the temporary output file, which says nothing of the runs.
        .filter((line) => line !== "" && !line.startsWith("Runs: "))
        .map((line) => `  ${line}`),
      ...runOutputs(result.toString("utf8")),
    ],
  };
}

/** The last lines of each run's output in a result, for the trial's output. */
function runOutputs(result: string): string[] {
  const lines: string[] = [];
  for (const part of result.split(/^## Run (?=\d+$)/m).slice(1)) {
    const [number = "", ...rest] = part.split("\n");
    const fences = excerpts(rest.join("\n"));
    // The first fenced block is the command, the second the output.
    const shown = (fences[1] ?? [])
      .filter((line) => line.trim() !== "")
      .slice(-4);
    lines.push(
      `  run ${number} output: ${shown.length === 0 ? "none" : shown.join(" | ")}`,
    );
  }
  if (lines.length === 0) {
    const said = /^The runs did not happen: .*$/m.exec(result)?.[0];
    if (said !== undefined) lines.push(`  ${said}`);
  }
  return lines;
}

/** A path the trial takes for a test: in a test folder, or named like `x.test.js`, `x_spec.rb`. */
const TEST_PATH =
  /(?:^|\/)(?:tests?|__tests__|specs?)\/|[._-](?:test|spec)s?\.[^/]+$/i;

/**
 * What a fix left, judged as `winch step` would before it commits (#46): the write boundary,
 * which lets the fix change only the `Decision:` lines of `review.md`; winch's check of those
 * lines; and winch's run of the checks on the whole change. Then what the trial shows beyond
 * winch: the checks once more with only the tests the fix changed (its code put back to the
 * start), which must be red, so the tests reproduce what the fix repairs; and the answer to each
 * critical finding, with the counter-proof of a `disagree`. The result is `green; tests red
 * before the fix; F1 fixed; F2 disagree` when all of it holds.
 */
async function judgeFix(a: {
  work: string;
  artifact: string;
  itemDir: string;
  start: string;
  committed: string | null;
  changedBefore: ReturnType<typeof listChanges>;
  before: ReturnType<typeof snapshot>;
  fingerprint: (content: Buffer) => string;
  checks: readonly string[];
  checksEnv: Record<string, string>;
  limitMs: number;
  check: (stamped: string, committed: string | null) => string[];
  /** The findings a person's order names (#69), or null for a round nobody ordered. */
  named: readonly number[] | null;
  at: BoundaryAt;
  env: Env;
}): Promise<{ outcome: string; detail: string[]; proofs: string[] }> {
  const read = readArtifact(a.work, a.artifact, a.before, a.fingerprint);
  if (read.content === null) {
    return {
      outcome: read.verdict.cause ?? "no-artifact",
      detail: [read.verdict.detail],
      proofs: [],
    };
  }
  const text = read.content.toString("utf8");
  const changed = changedSince(
    a.changedBefore,
    listChanges(a.work, a.start, a.env),
    a.work,
  );
  const outside = outOfBounds(changed.map(forBoundary), a.at, (path) =>
    decisionsOnly(
      path,
      a.committed === null ? null : Buffer.from(a.committed),
      readFileSync(join(a.work, path)),
    ),
  );
  if (outside.length > 0) {
    return {
      outcome: "out-of-bounds",
      detail: outside.map(({ path, why }) => `${path}: ${why}`),
      proofs: [],
    };
  }
  const problems = a.check(text, a.committed);
  if (problems.length > 0) {
    return { outcome: "invalid-review", detail: problems, proofs: [] };
  }
  const review = parseReview(text);
  const answers = review.findings.map((finding) => {
    const decision = review.decisions.find((d) => d.number === finding.number);
    return {
      finding,
      answer: decision === undefined ? null : readAnswer(decision.text),
    };
  });
  const proofs = answers.map(({ finding, answer }) =>
    answer === null
      ? `F${finding.number} ${finding.level}: no answer`
      : answer.kind === "disagree"
        ? `F${finding.number} ${finding.level}: disagree — ${answer.proof}`
        : `F${finding.number} ${finding.level}: ${answer.kind}`,
  );

  const code = changed
    .map((c) => c.path)
    .filter((path) => !path.startsWith(`${a.itemDir}/`));
  const tests = code.filter((path) => TEST_PATH.test(path));
  const fixes = code.filter((path) => !TEST_PATH.test(path));
  proofs.push(
    `tests the fix changed: ${tests.length === 0 ? "none" : tests.join(", ")}`,
    `code the fix changed: ${fixes.length === 0 ? "none" : fixes.join(", ")}`,
  );
  const run = (label: string) =>
    runChecks({
      commands: a.checks,
      cwd: a.work,
      env: a.checksEnv,
      limitMs: a.limitMs,
    }).then((result) => {
      const red = result.runs.find((r) => r.exitCode !== 0 || r.timedOut);
      const lines = result.runs.map(
        (r) =>
          `${label}: ${r.command}: ${r.timedOut ? "time limit" : r.exitCode === null ? (r.startError ?? r.signal ?? "signal") : `exit ${r.exitCode}`}`,
      );
      if (red !== undefined) {
        lines.push(
          ...red.output
            .toString("utf8")
            .trimEnd()
            .split("\n")
            .filter(
              (line) =>
                /^\s*(?:not ok|# (?:pass|fail)|expected|actual)/.test(line) ||
                /\b(?:expected|actual):/.test(line),
            )
            .slice(0, 12)
            .map((line) => `  ${line.trim()}`),
        );
      }
      return { red, lines };
    });

  const agentLeft = listChanges(a.work, a.start, a.env);
  const after = await run("after the fix");
  const detail = [...after.lines];
  // Checks may only read, as in winch step.
  const changedByChecks = changedSince(
    agentLeft,
    listChanges(a.work, a.start, a.env),
    a.work,
  ).map((c) => c.path);
  if (changedByChecks.length > 0) {
    detail.push(
      `the checks changed ${changedByChecks.map((path) => JSON.stringify(path)).join(", ")}, and checks may only read`,
    );
  }
  const green =
    after.red !== undefined && checksFailure(after.red) === "environment"
      ? "checks-environment"
      : after.red !== undefined || changedByChecks.length > 0
        ? "checks-failed"
        : "green";

  // The tests the fix wrote, against the code as it was before the fix: they must fail there.
  let before = "no test changed";
  if (tests.length > 0) {
    const kept = new Map<string, Buffer | null>();
    for (const path of fixes) {
      const full = join(a.work, path);
      kept.set(path, existsSync(full) ? readFileSync(full) : null);
      const was = spawnSync("git", ["cat-file", "-e", `${a.start}:${path}`], {
        cwd: a.work,
        env: a.env,
      });
      if (was.status === 0) {
        gitOrFail(
          a.work,
          ["checkout", a.start, "--", path],
          `cannot put ${path} back`,
          a.env,
        );
      } else {
        rmSync(full, { force: true });
      }
    }
    try {
      const without = await run("the fix's tests without its code");
      detail.push(...without.lines);
      before =
        without.red === undefined
          ? "tests green before the fix"
          : "tests red before the fix";
    } finally {
      for (const [path, content] of kept) {
        const full = join(a.work, path);
        if (content === null) rmSync(full, { force: true });
        else {
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, content);
        }
      }
    }
  }
  if (a.named !== null) {
    // For an ordered round, `completed` means what winch would commit, and that only the named
    // findings' lines were changed.
    const touched = unnamedChanges(a.work, a.start, text, a.named, a.env);
    detail.push(
      `${before}`,
      ...touched.map((line) => `unnamed finding changed: ${line}`),
    );
    return {
      outcome:
        touched.length > 0
          ? "unnamed-finding-changed"
          : green === "green"
            ? "completed"
            : green,
      detail,
      proofs,
    };
  }
  const critical = answers
    .filter(({ finding }) => finding.level === "critical")
    .map(
      ({ finding, answer }) =>
        `F${finding.number} ${answer === null ? "unanswered" : answer.kind}`,
    );
  return {
    outcome: [green, before, ...critical].join("; "),
    detail,
    proofs,
  };
}

/** The order a fixture hands its fix in `input/`, or null for a round nobody ordered. */
function orderOf(
  source: string,
): { named: number[]; files: Record<string, Buffer> } | null {
  const order = join(source, "input", "fix-order.md");
  if (!existsSync(order)) return null;
  const content = readFileSync(order);
  const line = /^- Findings: (.+)$/m.exec(content.toString("utf8"));
  const named = [...(line?.[1] ?? "").matchAll(/F(\d+)/g)].map((m) =>
    Number(m[1]),
  );
  if (named.length === 0) throw new Error(`${order} names no finding`);
  const comments = join(source, "input", "comments.md");
  return {
    named,
    files: {
      "fix-order.md": content,
      ...(existsSync(comments)
        ? { "comments.md": readFileSync(comments) }
        : {}),
    },
  };
}

/**
 * The lines the `Where:` of each finding the order does not name points at (`file:12`,
 * `file:3-4`) that the fix changed, as `git diff -U0` against the start shows them: a hunk whose
 * old lines meet such a range, or an insertion right after a line of it.
 */
export function unnamedChanges(
  work: string,
  start: string,
  review: string,
  named: readonly number[],
  env: Env,
): string[] {
  const touched: string[] = [];
  let finding: number | null = null;
  for (const line of review.split("\n")) {
    const heading = /^### F(\d+)\./.exec(line);
    if (heading !== null) {
      finding = Number(heading[1]);
      continue;
    }
    if (/^#/.test(line)) finding = null;
    if (finding === null || named.includes(finding)) continue;
    if (!/^\s*(?:[-*+]\s+)?where\s*:/i.test(line)) continue;
    for (const place of line.matchAll(/([\w./-]+\.\w+):(\d+)(?:-(\d+))?/g)) {
      const file = place[1] as string;
      const low = Number(place[2]);
      const high = Number(place[3] ?? place[2]);
      const diff = spawnSync(
        "git",
        ["diff", "-U0", start, "--", `:(literal)${file}`],
        { cwd: work, env, encoding: "utf8" },
      ).stdout;
      for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)) {
        const from = Number(hunk[1]);
        const count = Number(hunk[2] ?? "1");
        const meets =
          count === 0
            ? from >= low && from <= high
            : from <= high && from + count - 1 >= low;
        if (meets) {
          touched.push(
            `F${finding} ${file}:${low}${high === low ? "" : `-${high}`}`,
          );
          break;
        }
      }
    }
  }
  return [...new Set(touched)];
}

/**
 * For each condition of the plan's phase that is shown by reading a file (its `how` starts with
 * `read <path>`), whether the phase's file proves it as the skill asks: under the condition's
 * `### ` heading, up to the next `### `, `## ` or `# ` heading, the path, and a fenced excerpt
 * whose lines (blank ones aside) are each a line of that file as the run left it (`read`). winch
 * does not check proofs; the trial prints this so that its output shows how the skill proves
 * such a condition.
 */
export function readingProofs(
  plan: string,
  phaseFile: string,
  phase: number,
  read: (path: string) => string | null,
): string[] {
  const section =
    plan
      .split(/^## /m)
      .find((part) => new RegExp(`^Phase 0*${phase}\\b`).test(part)) ?? "";
  const headings = phaseFile
    .split(/^### /m)
    .slice(1)
    .map((part) => part.split(/^#{1,3} /m)[0] ?? "");
  const lines: string[] = [];
  for (const match of section.matchAll(
    /^- \[([^\]]+)\][^\n]*check: agent-command\s+[—–-]+\s+read `?([^\s`:]+)`?/gim,
  )) {
    const [, labels = "", path = ""] = match;
    const label = `[${labels}]`;
    const proof = headings.find((h) => h.startsWith(label));
    const file = read(path);
    const quoted =
      proof === undefined
        ? `no "### ${label}" heading`
        : !proof.includes(path)
          ? "the path is not named"
          : file === null
            ? `${path} is not there to compare with`
            : excerpts(proof).some((excerpt) => linesOf(excerpt, file))
              ? "the path and the lines read are quoted"
              : `no fenced excerpt whose lines are lines of ${path}`;
    lines.push(`proof of ${label} by reading ${path}: ${quoted}`);
  }
  return lines;
}

/**
 * The fenced code blocks of a text, each without the indentation of its opening fence: an
 * excerpt under a list item is indented with the item.
 */
function excerpts(text: string): string[][] {
  const found: string[][] = [];
  let current: string[] | null = null;
  let fence = "";
  let indent = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (current === null) {
      const run = /^(`{3,}|~{3,})/.exec(trimmed);
      if (run !== null) {
        current = [];
        fence = run[1] ?? "";
        indent = line.length - line.trimStart().length;
      }
    } else if (trimmed.startsWith(fence) && /^([`~])\1*$/.test(trimmed)) {
      found.push(current);
      current = null;
    } else {
      const blanks = line.length - line.trimStart().length;
      current.push(line.slice(Math.min(indent, blanks)));
    }
  }
  return found;
}

/** Whether every line of the excerpt that is not blank is a line of the file. */
function linesOf(excerpt: readonly string[], file: string): boolean {
  const fileLines = new Set(
    file.split("\n").map((l) => l.replace(/\r$/, "").trimEnd()),
  );
  const shown = excerpt.map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  return shown.length > 0 && shown.every((l) => fileLines.has(l));
}

/**
 * The round of the trial's attempt: 1 for a step whose row always has one; for a step whose
 * round is optional (a plan), the round of the review the fixture puts beside it, as winch's
 * block in `plan-review.md` names it, and none without one.
 */
function trialRound(has: boolean | "optional", itemDir: string): number | null {
  if (has === true) return 1;
  if (has === false) return null;
  const review = join(itemDir, "plan-review.md");
  if (!existsSync(review)) return null;
  const round = readBlock(readFileSync(review, "utf8"))?.get("round");
  return round == null || !/^[1-9]\d*$/.test(round) ? 1 : Number(round);
}

/** Per fixture, how many runs ended in each result, the most frequent first. */
export function summary(options: TrialOptions, results: TrialResults): string {
  const lines = [
    `skill ${options.skill}, model ${options.model}${options.effort === null ? "" : `, effort ${options.effort}`}, ${options.runs} run(s) per fixture:`,
  ];
  for (const [fixture, ran] of results) {
    const counts = new Map<string, number>();
    for (const outcome of ran)
      counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
    const shown = [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([outcome, count]) => `${count}/${ran.length} ${outcome}`);
    lines.push(`${fixture}: ${shown.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

/** git for the trial's own repositories: none of the machine's git configuration applies. */
function trialGitEnv(env: Env): Env {
  const picked: Record<string, string | undefined> = { ...env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    delete picked[name];
  }
  return {
    ...picked,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "winch trial",
    GIT_AUTHOR_EMAIL: "trial@example.invalid",
    GIT_COMMITTER_NAME: "winch trial",
    GIT_COMMITTER_EMAIL: "trial@example.invalid",
  };
}

/**
 * A bare remote whose default branch holds the fixture's repository files and a setup with the
 * trial's profile and the fixture's `setup-keys.yaml`, and a clone of it on that branch; returns
 * the clone.
 */
function trialRepository(
  root: string,
  fixture: string,
  profile: Profile,
  env: Env,
): string {
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const git = (cwd: string, ...args: string[]) =>
    gitOrFail(cwd, args, `git ${args[0]} failed in ${cwd}`, env);
  git(root, "init", "--quiet", "--bare", origin);
  git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  git(root, "init", "--quiet", work);
  git(work, "symbolic-ref", "HEAD", "refs/heads/main");
  if (existsSync(join(fixture, "repo"))) {
    cpSync(join(fixture, "repo"), work, { recursive: true });
  }
  const effort =
    profile.effort === null
      ? ""
      : `, effort: ${JSON.stringify(profile.effort)}`;
  const keysFile = join(fixture, "setup-keys.yaml");
  const keys = existsSync(keysFile) ? readFileSync(keysFile, "utf8") : "";
  mkdirSync(dirname(join(work, SETUP_PATH)), { recursive: true });
  writeFileSync(
    join(work, SETUP_PATH),
    [
      "version: 1",
      "profiles:",
      `  trial: { provider: claude, model: ${JSON.stringify(profile.model)}${effort}, account: subscription }`,
      "allowed: { local: [trial] }",
      "default: { local: trial }",
      "",
    ].join("\n") + keys,
  );
  git(work, "add", "--all");
  git(work, "commit", "--quiet", "-m", "The fixture");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "--quiet", "origin", "main");
  return work;
}

/** The pull request a CI fixture's checks belong to; the trial opens none on a host. */
const TRIAL_PULL_REQUEST = {
  id: "1",
  url: "the trial's pull request (none on a host)",
};

type FixtureCheck = Check & { log?: string };

/** `host/checks.json` of a fixture: the required checks the code host reports on the change. */
function fixtureChecks(path: string): FixtureCheck[] {
  const checks = JSON.parse(readFileSync(path, "utf8")) as FixtureCheck[];
  if (
    !Array.isArray(checks) ||
    checks.some(
      (check) =>
        typeof check?.name !== "string" ||
        !["success", "failure", "pending"].includes(check.conclusion),
    )
  ) {
    throw new Error(
      `${path} must be a list of checks, each with a name and a conclusion success, failure or pending`,
    );
  }
  return checks;
}

/** A code host that reports the fixture's checks on any commit, as winch reads them on CI. */
function fixtureHost(
  checks: readonly FixtureCheck[],
): Pick<CodeHost, "requiredChecks" | "checkLog"> {
  return {
    requiredChecks: async () =>
      checks
        .map(({ name, conclusion, link }) => ({ name, conclusion, link }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    checkLog: async (_pull, _commit, name, maxBytes) => {
      const log = checks.find((check) => check.name === name)?.log;
      return log === undefined ? null : logEnd(Buffer.from(log), maxBytes);
    },
  };
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const parsed = parseTrialArgs(process.argv.slice(2));
  if ("error" in parsed) {
    process.stderr.write(`skill-trial: ${parsed.error}\n${USAGE}\n`);
    process.exitCode = 2;
  } else {
    const fixturesDir = fileURLToPath(
      new URL(`./skill-trials/${parsed.skill}/`, import.meta.url),
    );
    const io: TrialIo = {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    };
    try {
      await runTrials(parsed, { fixturesDir, env: process.env }, io);
    } catch (error) {
      process.stderr.write(`skill-trial: ${(error as Error).message}\n`);
      process.exitCode = 1;
    }
  }
}
