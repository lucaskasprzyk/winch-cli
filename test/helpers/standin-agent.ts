import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFile } from "./git-repo.ts";

/**
 * A plan that passes the completeness check against the `requirements.md` the take writes for
 * the item of `trackerWith()`: one criterion, `C1`, and no resources; `heading` tells plans
 * apart.
 */
export function completePlan(heading = "# Plan"): string {
  return `${heading}

## End state

\`hello\` prints a greeting.

## Phase 1 — Greet

Intent: print a greeting.

- [C1] \`hello\` prints a greeting — check: agent-command — run \`hello\` and read its output

## Open questions

none
`;
}

/** `plan` as winch commits it when the default branch holds no vision file. */
export function withNoVision(plan: string): string {
  return `${plan.trimEnd()}\n\n## Vision\n\nnone in repo\n`;
}

/** What the stand-in does with the step's artifact. */
export type ArtifactAction =
  | "write"
  | "empty"
  | "directory"
  | "copy-skill"
  | "none"
  /** Replaces the item folder with a symlink to a folder outside the repository holding plan.md. */
  | "symlink-item-folder"
  /** Replaces the item folder with a symlink to another item folder that holds plan.md. */
  | "symlink-sibling"
  /** Replaces `.winch` with a symlink to a copy outside the repository holding plan.md. */
  | "symlink-winch"
  /** Makes plan.md a hard link to a file outside the repository. */
  | "hard-link"
  | "nul-bytes"
  /** Only moves the times of the plan.md that is already there. */
  | "touch";

export interface StandInBehaviour {
  artifact: ArtifactAction;
  /** Written to stdout as the single JSON result; null writes nothing. */
  output?: Record<string, unknown> | null;
  exitCode?: number;
  stderr?: string;
  /** Starts a process of its own that waits a minute, and records both process ids. */
  spawnChild?: boolean;
  /** Waits this long before acting on the artifact. */
  hangMs?: number;
  /**
   * Leaves a process behind when it exits; after this many milliseconds that process
   * replaces plan.md with a symlink to a file outside and writes the marker file `left-behind`.
   */
  leaveBehindMs?: number;
  /** The text of plan.md; `completePlan()` by default. */
  plan?: string;
  /** The bytes of plan.md, in place of `plan`. */
  planBytes?: Buffer;
  /** Writes these files, relative to the repository root, after acting on the artifact. */
  alsoWrite?: Record<string, string>;
  /** Writes these files, named by the hex of their names' bytes, relative to the root. */
  alsoWriteHex?: Record<string, string>;
  /** Removes these paths, relative to the repository root, after writing. */
  remove?: string[];
  /** Renames these paths, relative to the repository root, to the paths given, after removing. */
  rename?: Record<string, string>;
  /** Puts a symbolic link at each path, relative to the root, holding the target as written. */
  links?: Record<string, string>;
  /** Replaces these paths, relative to the repository root, with links to a file outside. */
  linkOutside?: string[];
  /**
   * What it does to the metrics journal: append an end line of its own for the running
   * attempt (completed, cost 0), or empty the journal.
   */
  journal?: "forge-end" | "truncate";
  /** Replaces these paths, relative to the repository root, with directories holding a file. */
  directories?: string[];
  /** Sets these modes on paths relative to the repository root, after the directories. */
  chmod?: Record<string, number>;
  /** Runs these git commands in the repository, as the user `agent`, after everything else. */
  git?: string[][];
  /** The artifact's name in the item folder; `plan.md` by default. */
  artifactName?: string;
  /** Writes these files into the input directory (`WINCH_INPUT_DIR`) after acting on the artifact. */
  writeInputs?: Record<string, string>;
  /**
   * Makes a directory `locked` with a file in the input directory, takes every permission from
   * it, and leaves the input directory itself readable but not writable (mode 0500).
   */
  lockInputDir?: boolean;
}

/** What the stand-in saw when winch started it. */
export interface StandInRecord {
  pid: number;
  childPid: number | null;
  leftPid: number | null;
  args: string[];
  envNames: string[];
  env: Record<string, string>;
  cwd: string;
  skill: string;
  requirements: string;
  /** Each file in the input directory when the agent started, base64 by name; null without one. */
  inputs: Record<string, string> | null;
  /** The artifact as it stood in the item folder when the agent started; null when none stood there. */
  artifactBefore: string | null;
}

export const REPORTED_RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Wrote the plan.",
  total_cost_usd: 0.0123,
  usage: {
    input_tokens: 1200,
    output_tokens: 340,
    cache_read_input_tokens: 5000,
    cache_creation_input_tokens: 800,
  },
};

export interface StandIn {
  /** The directory to put ahead of everything else on PATH. */
  bin: string;
  /** Where the stand-in records what it saw; it appears whole, never half written. */
  recordPath: string;
  /** Written by the process left behind, if it ever acts. */
  leftBehindMarker: string;
  /** What the last run saw; throws when the stand-in never ran. */
  record: () => StandInRecord;
}

/**
 * An executable named `claude` that plays the agent: it records its arguments and
 * environment, acts on the artifact as told, prints a result and exits. It never calls a model.
 */
export function standInAgent(
  parent: string,
  behaviour: StandInBehaviour,
): StandIn {
  const bin = mkdtempSync(join(parent, "agent-"));
  const recordPath = join(bin, "record.json");
  const config = {
    record: recordPath,
    artifact: behaviour.artifact,
    output: behaviour.output === undefined ? REPORTED_RESULT : behaviour.output,
    exitCode: behaviour.exitCode ?? 0,
    stderr: behaviour.stderr ?? "",
    spawnChild: behaviour.spawnChild ?? false,
    hangMs: behaviour.hangMs ?? 0,
    leaveBehindMs: behaviour.leaveBehindMs ?? 0,
    plan: behaviour.plan ?? completePlan(),
    planBase64: behaviour.planBytes?.toString("base64") ?? null,
    alsoWrite: behaviour.alsoWrite ?? {},
    alsoWriteHex: behaviour.alsoWriteHex ?? {},
    remove: behaviour.remove ?? [],
    rename: behaviour.rename ?? {},
    links: behaviour.links ?? {},
    linkOutside: behaviour.linkOutside ?? [],
    journal: behaviour.journal ?? null,
    directories: behaviour.directories ?? [],
    chmod: behaviour.chmod ?? {},
    git: behaviour.git ?? [],
    artifactName: behaviour.artifactName ?? "plan.md",
    writeInputs: behaviour.writeInputs ?? {},
    lockInputDir: behaviour.lockInputDir ?? false,
    outside: join(bin, "outside"),
    marker: join(bin, "left-behind"),
  };
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const config = ${JSON.stringify(config)};
const dir = process.env.WINCH_ITEM_DIR;
const artifact = path.join(dir, config.artifactName);
const inputDir = process.env.WINCH_INPUT_DIR;
const inputs = inputDir === undefined
  ? null
  : Object.fromEntries(fs.readdirSync(inputDir).sort().map((name) => [name, fs.readFileSync(path.join(inputDir, name)).toString("base64")]));
const plan = config.planBase64 === null ? config.plan : Buffer.from(config.planBase64, "base64");
const child = config.spawnChild
  ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" })
  : null;
const leftBehind = config.leaveBehindMs > 0
  ? spawn(process.execPath, ["-e", \`
      const fs = require("node:fs");
      setTimeout(() => {
        fs.mkdirSync(\${JSON.stringify(config.outside)}, { recursive: true });
        const target = \${JSON.stringify(config.outside)} + "/elsewhere.md";
        fs.writeFileSync(target, "# Not the plan");
        fs.rmSync(\${JSON.stringify(path.join(dir, "plan.md"))}, { force: true });
        fs.symlinkSync(target, \${JSON.stringify(path.join(dir, "plan.md"))});
        fs.writeFileSync(\${JSON.stringify(config.marker)}, "acted");
      }, \${config.leaveBehindMs});
    \`], { stdio: "ignore" })
  : null;
// Without this the stand-in would wait for it, and it would not be left behind.
leftBehind?.unref();
// Written to a temporary name and renamed, so a reader never sees half a record.
fs.writeFileSync(config.record + ".tmp", JSON.stringify({
  pid: process.pid,
  childPid: child === null ? null : child.pid,
  leftPid: leftBehind === null ? null : leftBehind.pid,
  args: process.argv.slice(2),
  envNames: Object.keys(process.env).sort(),
  env: process.env,
  cwd: process.cwd(),
  skill: fs.readFileSync(process.env.WINCH_SKILL_FILE, "utf8"),
  requirements: fs.readFileSync(path.join(dir, "requirements.md"), "utf8"),
  inputs,
  artifactBefore: fs.existsSync(artifact) ? fs.readFileSync(artifact, "utf8") : null,
}));
fs.renameSync(config.record + ".tmp", config.record);
function act() {
  const outside = config.outside;
  if (config.artifact === "write") {
    fs.mkdirSync(path.dirname(artifact), { recursive: true });
    fs.writeFileSync(artifact, plan);
  }
  if (config.artifact === "empty") fs.writeFileSync(artifact, "");
  if (config.artifact === "directory") fs.mkdirSync(artifact);
  if (config.artifact === "copy-skill") fs.copyFileSync(process.env.WINCH_SKILL_FILE, artifact);
  if (config.artifact === "symlink-item-folder") {
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "plan.md"), plan);
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(outside, dir);
  }
  if (config.artifact === "symlink-sibling") {
    const sibling = path.join(path.dirname(dir), "0-other-item");
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, "plan.md"), plan);
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(sibling, dir);
  }
  if (config.artifact === "symlink-winch") {
    const winch = path.join(process.cwd(), ".winch");
    const copy = path.join(outside, "winch");
    fs.mkdirSync(path.join(copy, "items", path.basename(dir)), { recursive: true });
    fs.writeFileSync(path.join(copy, "items", path.basename(dir), "plan.md"), plan);
    fs.rmSync(winch, { recursive: true });
    fs.symlinkSync(copy, winch);
  }
  if (config.artifact === "hard-link") {
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "plan.md"), plan);
    fs.linkSync(path.join(outside, "plan.md"), artifact);
  }
  if (config.artifact === "nul-bytes") fs.writeFileSync(artifact, Buffer.alloc(64));
  if (config.artifact === "touch") {
    const later = new Date(Date.now() + 60000);
    fs.utimesSync(artifact, later, later);
  }
  // Removed first, so a file can take the place of a removed directory and the reverse.
  for (const file of config.remove) {
    fs.rmSync(path.join(process.cwd(), file), { recursive: true, force: true });
  }
  for (const [file, text] of Object.entries(config.alsoWrite)) {
    fs.mkdirSync(path.dirname(path.join(process.cwd(), file)), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), file), text);
  }
  for (const [hex, text] of Object.entries(config.alsoWriteHex)) {
    fs.writeFileSync(Buffer.concat([Buffer.from(process.cwd() + "/"), Buffer.from(hex, "hex")]), text);
  }
  for (const [from, to] of Object.entries(config.rename)) {
    fs.mkdirSync(path.dirname(path.join(process.cwd(), to)), { recursive: true });
    fs.renameSync(path.join(process.cwd(), from), path.join(process.cwd(), to));
  }
  for (const [file, target] of Object.entries(config.links)) {
    fs.mkdirSync(path.dirname(path.join(process.cwd(), file)), { recursive: true });
    fs.rmSync(path.join(process.cwd(), file), { recursive: true, force: true });
    fs.symlinkSync(target, path.join(process.cwd(), file));
  }
  for (const file of config.linkOutside) {
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "target"), "outside\\n");
    fs.rmSync(path.join(process.cwd(), file), { recursive: true, force: true });
    fs.symlinkSync(path.join(outside, "target"), path.join(process.cwd(), file));
  }
  const journal = path.join(process.cwd(), ".winch-metrics/journal.jsonl");
  if (config.journal === "truncate") fs.writeFileSync(journal, "");
  if (config.journal === "forge-end") {
    const starts = fs.readFileSync(journal, "utf8").trim().split("\\n").map((line) => JSON.parse(line)).filter((r) => r.kind === "start");
    const attemptId = starts[starts.length - 1].attemptId;
    fs.appendFileSync(journal, JSON.stringify({ v: 1, kind: "end", attemptId, item: "1", endedAt: new Date().toISOString(), tokens: null, costUsd: 0, costSource: "reported", outcome: "completed", failureCause: null }) + "\\n");
  }
  for (const file of config.directories) {
    const target = path.join(process.cwd(), file);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "inside"), "from the agent\\n");
  }
  for (const [file, mode] of Object.entries(config.chmod)) {
    fs.chmodSync(path.join(process.cwd(), file), mode);
  }
  for (const [file, text] of Object.entries(config.writeInputs)) {
    fs.writeFileSync(path.join(inputDir, file), text);
  }
  if (config.lockInputDir) {
    fs.mkdirSync(path.join(inputDir, "locked"));
    fs.writeFileSync(path.join(inputDir, "locked", "inside"), "x\\n");
    fs.chmodSync(path.join(inputDir, "locked"), 0o000);
    fs.chmodSync(inputDir, 0o500);
  }
  for (const args of config.git) {
    require("node:child_process").execFileSync("git", ["-c", "user.name=agent", "-c", "user.email=agent@example.invalid", ...args], { stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  }
  if (config.output !== null) process.stdout.write(JSON.stringify(config.output) + "\\n");
  process.stderr.write(config.stderr);
  process.exitCode = config.exitCode;
  if (child !== null) child.kill();
}
if (config.hangMs > 0) setTimeout(act, config.hangMs);
else act();
`;
  const path = join(bin, "claude");
  writeFile(path, script);
  chmodSync(path, 0o755);
  return {
    bin,
    recordPath,
    leftBehindMarker: config.marker,
    record: () => JSON.parse(readFileSync(recordPath, "utf8")),
  };
}
