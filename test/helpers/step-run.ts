import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { devNull } from "node:os";
import { delimiter, join } from "node:path";
import { criteriaOf, descriptionFields } from "../../src/fields.ts";
import { type Context, run } from "../../src/main.ts";
import { DEFAULT_JOURNAL } from "../../src/metrics.ts";
import { requirementsText } from "../../src/take.ts";
import { TrackerError } from "../../src/tracker/contract.ts";
import { git, type Repos, testHome, writeFile } from "./git-repo.ts";
import { MemoryHost } from "./memory-host.ts";
import { MemoryTracker } from "./memory-tracker.ts";

// What the tests of `winch step` share: the item, the stand-ins, the environment, and ways
// to put a repository into the state an earlier run or a person would leave.

export const TITLE = "Add a greeting";
/** A description in the shape of an issue form, with one criterion in its "Done when" field. */
export const DESCRIPTION = "### Done when\n\n1. `hello` prints a greeting.";
export const ITEM_DIR = ".winch/items/1-add-a-greeting";
export const BRANCH = "winch/1-add-a-greeting";

export type TrackerOperation = "link" | "state" | "event" | "origin";

/** The clock `step` hands winch, so the take writes the same date on every day the tests run. */
export const TAKE_NOW = new Date("2026-12-01T12:00:00.000Z");

/**
 * The `requirements.md` the take writes for the item of `trackerWith()` (revision 1), on the
 * day given: for a branch seeded as an earlier run would have left it.
 */
export function takenRequirements(
  description = DESCRIPTION,
  date = TAKE_NOW.toISOString().slice(0, 10),
): string {
  return requirementsText(
    {
      ref: "1",
      title: TITLE,
      description,
      descriptionRevision: "1@1",
      closed: false,
      signals: ["ready"],
    },
    criteriaOf(
      descriptionFields(description).find((field) => field.name === "Done when")
        ?.text ?? "",
    ),
    [],
    date,
  );
}

/** Who set the item's run signal in `trackerWith`, and when. */
export const ACTOR = "alice";
export const SIGNAL_AT = "2026-12-01T10:00:00.000Z";

/** The in-memory tracker with faults a test can arm for the next call of an operation. */
export class FaultyTracker extends MemoryTracker {
  readonly #faults = new Map<TrackerOperation, number>();

  fail(operation: TrackerOperation, times = 1): void {
    this.#faults.set(operation, times);
  }

  override async linkPullRequest(
    ...args: Parameters<MemoryTracker["linkPullRequest"]>
  ) {
    this.#fault("link");
    return super.linkPullRequest(...args);
  }

  override async writeStateComment(
    ...args: Parameters<MemoryTracker["writeStateComment"]>
  ) {
    this.#fault("state");
    return super.writeStateComment(...args);
  }

  override async postEvent(...args: Parameters<MemoryTracker["postEvent"]>) {
    this.#fault("event");
    return super.postEvent(...args);
  }

  override async signalOrigin(
    ...args: Parameters<MemoryTracker["signalOrigin"]>
  ) {
    this.originReads += 1;
    this.#fault("origin");
    return super.signalOrigin(...args);
  }

  /**
   * The take's read of the time of `ready`: not counted in `originReads` and not subject to the
   * "origin" fault, which stay about the `run` signal.
   */
  override async signalSetAt(
    ...args: Parameters<MemoryTracker["signalSetAt"]>
  ): Promise<string | null> {
    const origin = await MemoryTracker.prototype.signalOrigin.call(
      this,
      ...args,
    );
    return origin?.at ?? null;
  }

  /** How often the origin of a signal was asked for. */
  originReads = 0;

  #fault(operation: TrackerOperation): void {
    const left = this.#faults.get(operation) ?? 0;
    if (left === 0) return;
    this.#faults.set(operation, left - 1);
    throw new TrackerError("failed", `${operation} failed on purpose`);
  }
}

export function trackerWith(
  closed = false,
  description = DESCRIPTION,
): FaultyTracker {
  const tracker = new FaultyTracker({
    signals: {
      ready: { label: "winch:ready" },
      run: { label: "winch:run" },
      "needs-human": { label: "winch:needs-human" },
    },
    refPrefix: null,
    bodyFormat: "markdown",
    actor: "winch",
    openStatus: "open",
    closedStatus: "closed",
  });
  const ref = tracker.addItem({
    title: TITLE,
    description,
    closed,
  });
  tracker.setSignalBy(ref, "ready", ACTOR, SIGNAL_AT);
  tracker.setSignalBy(ref, "run", ACTOR, SIGNAL_AT);
  return tracker;
}

/**
 * Built from scratch so the runner's own variables (CI, tokens) do not leak in. The machine's
 * PATH follows for git, so `bin` must hold a stand-in `claude`: whether a real one is installed
 * must never decide a test.
 */
export function envWith(bin: string, extra: Record<string, string> = {}) {
  assert.ok(existsSync(join(bin, "claude")), `${bin} has no stand-in claude`);
  return {
    PATH: [bin, process.env.PATH ?? ""].join(delimiter),
    HOME: testHome,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GITHUB_TOKEN: "test-token-not-for-the-agent",
    ANTHROPIC_API_KEY: "test-key-not-for-a-subscription",
    // winch commits with the identity the clone's git has; a CI runner has none of its own.
    GIT_AUTHOR_NAME: "winch test",
    GIT_AUTHOR_EMAIL: "winch@example.invalid",
    GIT_COMMITTER_NAME: "winch test",
    GIT_COMMITTER_EMAIL: "winch@example.invalid",
    ...extra,
  };
}

/**
 * Makes origin name acme/widgets on GitHub while git still connects to the bare repository,
 * for winch run as a process, whose pull request adapter follows origin's URL.
 */
export function githubOrigin(r: Repos, work = r.work): void {
  const url = "https://github.com/acme/widgets.git";
  git(work, "config", "remote.origin.url", url);
  git(work, "config", `url.${r.origin}.insteadOf`, url);
}

/** Puts files on the item's branch on origin, as an earlier run or a person would have. */
export function seedBranch(
  r: Repos,
  files: Record<string, string>,
  branch = "winch/1-add-a-greeting",
): void {
  const dir = mkdtempSync(join(r.root, "seed-branch-"));
  git(r.root, "clone", "--quiet", r.origin, dir);
  git(dir, "switch", "--quiet", "-c", branch);
  for (const [path, text] of Object.entries(files)) {
    writeFile(join(dir, path), text);
  }
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "-m", "Seed the branch");
  git(dir, "push", "--quiet", "origin", branch);
}

export async function step(
  cwd: string,
  env: Context["env"],
  tracker: Context["tracker"] = () => trackerWith(),
  args = ["step", "plan", "1"],
  host: Context["host"] = () => new MemoryHost(),
) {
  let stdout = "";
  let stderr = "";
  const code = await run(
    args,
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    { cwd, env, tracker, host, now: () => TAKE_NOW },
  );
  return { code, stdout, stderr };
}

export function journalOf(work: string) {
  return join(work, DEFAULT_JOURNAL);
}

export function journalLines(work: string): Array<Record<string, unknown>> {
  const path = journalOf(work);
  if (!existsSync(path)) return [];
  // Each record brings the line break before it, so a blank line separates two records.
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

/** `winch` with exactly the context given, so the default adapters run unless replaced. */
export async function winch(args: string[], context: Context) {
  let stdout = "";
  let stderr = "";
  const code = await run(
    args,
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    context,
  );
  return { code, stdout, stderr };
}

/** A clone of origin on the item's branch: another machine, with an empty journal. */
export function cloneBranch(r: Repos, branch = BRANCH): string {
  const dir = mkdtempSync(join(r.root, "other-clone-"));
  git(r.root, "clone", "--quiet", "--branch", branch, r.origin, dir);
  return dir;
}

/** A file as the branch on origin holds it. */
export function onOrigin(r: Repos, path: string, branch = BRANCH): string {
  return git(r.origin, "show", `${branch}:${path}`);
}
