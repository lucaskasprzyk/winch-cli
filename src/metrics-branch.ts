// The metrics journal of runs on CI (#71). Every job there is a fresh clone, so each record of the
// local journal also goes to the branch `winch-metrics` on origin, one commit for each, and the
// metrics comment and the job summary are written from that branch. Only git objects are made and
// pushed: the working tree, the index and the branches of the clone stay as they are. Nothing in
// here fails a step. docs/architecture.md, "Metrics journal".

import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { renderMarkdown } from "./content/markdown.ts";
import { readOwnFile } from "./files.ts";
import { type Env, GIT_SAFETY, gitEnv } from "./git.ts";
import {
  attemptsOf,
  defaultJournalPath,
  type JournalRecord,
  type Place,
  publishedRecord,
  readJournal,
  readRecords,
  sameRecord,
  strictRecord,
} from "./metrics.ts";
import { type ItemJournal, jobSummaryContent } from "./metrics-comment.ts";
import { type Counters, parseRecord, RECORD_FILE } from "./record.ts";
import { journalOnBranch, type Setup } from "./setup.ts";

export const METRICS_BRANCH = "winch-metrics";
/** The journal on the branch, with the lines of the local one. */
export const BRANCH_JOURNAL = "journal.jsonl";
const REF = `refs/heads/${METRICS_BRANCH}`;
const TRACKING = `refs/remotes/origin/${METRICS_BRANCH}`;

/** How often records are pushed, each time on the tip origin has then. */
export const TRIES = 5;
/**
 * How long one append, and one read, may take with all its git calls. A fetch and a push of a small
 * file take seconds, and five tries with their pauses still fit; a remote that hangs must not hold
 * a step, which no other git call of winch guards against.
 */
export const APPEND_LIMIT_MS = 60_000;
export const READ_LIMIT_MS = 30_000;

export interface BranchOptions {
  limitMs?: number;
  /**
   * Waits before the try with this number (2 for the second), and ends at once when `signal` is
   * aborted; a test gives its own.
   */
  pause?: (attempt: number, signal: AbortSignal) => Promise<void>;
}

/** A record that is not known to be on the branch, and why, as one line. */
export interface NotAppended {
  record: JournalRecord;
  why: string;
}

/**
 * Appends to the branch the records it does not hold, one commit each, in one push. A push that is
 * refused because another job moved the branch is made again on the new tip. What is on the
 * branch is read from it before every push and after the last one, so a record whose push arrived
 * with an error is not written twice. Returns the records that are not there; never throws.
 */
export async function appendToBranch(
  repoDir: string,
  records: readonly JournalRecord[],
  env: Env,
  options: BranchOptions = {},
): Promise<NotAppended[]> {
  const pause = options.pause ?? randomPause;
  const conflicts: NotAppended[] = [];
  // As on reading, the first record of an attempt and a kind counts.
  let missing = records
    .filter(
      (record, index) =>
        records.findIndex(
          (other) =>
            other.kind === record.kind && other.attemptId === record.attemptId,
        ) === index,
    )
    .map(publishedRecord);
  if (missing.length === 0) return [];
  const git = new LimitedGit(repoDir, env, options.limitMs ?? APPEND_LIMIT_MS);
  let refused: { tip: string | null; why: string } | null = null;
  /** Pushes in a row that were refused although the branch stayed where it was. */
  let unmoved = 0;
  try {
    for (let pushes = 0; ; pushes += 1) {
      const at = await branchOnOrigin(git);
      const held = at.text.toString("utf8").split("\n").map(strictRecord);
      missing = missing.filter((record) => {
        const same = held.find(
          (there) =>
            there?.kind === record.kind && there.attemptId === record.attemptId,
        );
        if (same === undefined || same === null) return true;
        if (!sameRecord(publishedRecord(same), record)) {
          conflicts.push({
            record,
            why: `the branch already holds another ${record.kind} of that attempt, which stays`,
          });
        }
        return false;
      });
      if (missing.length === 0) return conflicts;
      if (refused !== null) {
        // The tips are compared, not git's words. Once more for a tip that did not move: the push
        // that won may not be visible yet.
        unmoved = at.tip === refused.tip ? unmoved + 1 : 0;
        if (unmoved === 2 || pushes === TRIES) {
          const { why } = refused;
          return [
            ...conflicts,
            ...missing.map((record) => ({
              record,
              why: `${why} (pushed ${pushes} times)`,
            })),
          ];
        }
      }
      const commit = await commitRecords(git, at, missing);
      const pushed = await git.run([
        "push",
        "--quiet",
        "origin",
        `${commit}:${REF}`,
      ]);
      if (pushed.ok) return conflicts;
      refused = { tip: at.tip, why: pushed.why };
      await git.within((signal) => pause(pushes + 2, signal));
    }
  } catch (error) {
    const why = (error as Error).message;
    return [...conflicts, ...missing.map((record) => ({ record, why }))];
  }
}

/** Every record on the branch, and how many lines of it are none; none when there is no branch. */
export async function readBranch(
  repoDir: string,
  env: Env,
  options: Pick<BranchOptions, "limitMs"> = {},
): Promise<{ records: JournalRecord[]; unreadable: number }> {
  const { records, unreadable } = await branchJournal(repoDir, env, options);
  return { records, unreadable };
}

/** As `readBranch()`, and whether origin has the branch at all. */
async function branchJournal(
  repoDir: string,
  env: Env,
  options: Pick<BranchOptions, "limitMs">,
): Promise<{ records: JournalRecord[]; unreadable: number; exists: boolean }> {
  const git = new LimitedGit(repoDir, env, options.limitMs ?? READ_LIMIT_MS);
  const { tip, text } = await branchOnOrigin(git);
  const lines = text
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const records = lines.map(strictRecord).filter((record) => record !== null);
  return {
    records,
    unreadable: lines.length - records.length,
    exists: tip !== null,
  };
}

/** Where an item's journal is, and what of it is read. */
export interface JournalAt {
  repoDir: string;
  item: string;
  setup: Setup;
  place: Place;
  env: Env;
}

/**
 * Takes to the branch what the local journal holds of the item's attempts on CI and the branch does
 * not: the record just written, and one an earlier push of this clone did not bring there. Does
 * nothing where the journal is the local file. Never fails: each record that is not there is said
 * on stderr and stays in the local journal.
 */
export async function collectRecords(
  at: JournalAt,
  stderr: (text: string) => void,
  prefix: string,
): Promise<void> {
  if (!journalOnBranch(at.setup, at.place)) return;
  let records: JournalRecord[];
  try {
    records = ofItemOnCi(readRecords(defaultJournalPath(at.repoDir)), at.item);
  } catch (error) {
    stderr(
      `${prefix}: nothing was written to the branch ${METRICS_BRANCH}, because the journal of this clone could not be read: ${(error as Error).message}\n`,
    );
    return;
  }
  const left = await appendToBranch(at.repoDir, records, at.env);
  for (const { record, why } of left) {
    stderr(
      `${prefix}: the ${record.kind} of attempt ${record.attemptId} is not known to be on the branch ${METRICS_BRANCH}: ${why}; it is in this clone's journal\n`,
    );
  }
}

/**
 * The attempts for the metrics comment. On CI those on the branch, with this clone's that did not
 * get there; else this machine's. Throws when the branch cannot be read: rows of this clone alone
 * would read as the item's.
 */
export async function itemJournal(at: JournalAt): Promise<ItemJournal> {
  const path = defaultJournalPath(at.repoDir);
  if (!journalOnBranch(at.setup, at.place)) {
    return { attempts: readJournal(path), collected: null };
  }
  const own = ofItemOnCi(readRecords(path), at.item);
  let branch: Awaited<ReturnType<typeof branchJournal>>;
  try {
    branch = await branchJournal(at.repoDir, at.env, {});
  } catch (error) {
    throw new Error(
      `the branch ${METRICS_BRANCH} could not be read: ${(error as Error).message}`,
    );
  }
  const held = new Set(
    branch.records.map((record) => `${record.kind} ${record.attemptId}`),
  );
  const missing = own.filter(
    (record) => !held.has(`${record.kind} ${record.attemptId}`),
  ).length;
  return {
    attempts: attemptsOf([...branch.records, ...own]),
    collected: {
      unreadable: branch.unreadable,
      missing,
      // No branch while this job holds records: every push of it failed, and so may other jobs'.
      whole: branch.exists || missing === 0,
    },
  };
}

/**
 * Appends the item's totals to the file GitHub Actions shows as the job's summary. Only on CI and
 * with `GITHUB_STEP_SUMMARY` set. Never fails: what goes wrong is said on stderr.
 */
export async function writeJobSummary(
  at: JournalAt,
  itemDir: string,
  stderr: (text: string) => void,
  prefix: string,
): Promise<void> {
  const file = at.env.GITHUB_STEP_SUMMARY;
  if (at.place !== "ci" || file === undefined || file === "") return;
  try {
    const journal = await itemJournal(at).catch((error): ItemJournal => {
      stderr(
        `${prefix}: the job summary counts this job only: ${(error as Error).message}\n`,
      );
      const attempts = readJournal(defaultJournalPath(at.repoDir));
      return { attempts, collected: null };
    });
    const content = jobSummaryContent(
      at.item,
      countersOf(at.repoDir, itemDir),
      journal,
    );
    appendFileSync(file, `${renderMarkdown(content)}\n`);
  } catch (error) {
    stderr(
      `${prefix}: the job summary was not written: ${(error as Error).message}\n`,
    );
  }
}

/** The counters of the record as the working tree holds it now; null when it holds none to read. */
function countersOf(repoDir: string, itemDir: string): Counters | null {
  try {
    const record = readOwnFile(repoDir, `${itemDir}/${RECORD_FILE}`);
    return record === null
      ? null
      : parseRecord(record.toString("utf8")).counters;
  } catch {
    return null;
  }
}

/** The records of the item's attempts whose start says they ran on CI. */
function ofItemOnCi(
  records: readonly JournalRecord[],
  item: string,
): JournalRecord[] {
  const attempts = new Set(
    records.flatMap((record) =>
      record.kind === "start" && record.place === "ci" && record.item === item
        ? [record.attemptId]
        : [],
    ),
  );
  return records.filter((record) => attempts.has(record.attemptId));
}

interface BranchTip {
  /** The commit the branch is at; null when origin has no such branch. */
  tip: string | null;
  /** The entries of its tree besides the journal, as `git ls-tree -z` prints them. */
  others: Buffer;
  /** The journal's file mode and bytes. */
  mode: string;
  text: Buffer;
}

/** The branch as origin has it now, fetched into its remote-tracking ref. */
async function branchOnOrigin(git: LimitedGit): Promise<BranchTip> {
  const none = Buffer.alloc(0);
  const listed = (await git.need(["ls-remote", "origin", REF])).toString(
    "utf8",
  );
  // ls-remote also lists a longer name that ends in this one.
  if (!listed.split("\n").some((line) => line.split("\t")[1] === REF)) {
    return { tip: null, others: none, mode: "100644", text: none };
  }
  await git.need([
    "fetch",
    "--quiet",
    "--no-tags",
    "origin",
    `+${REF}:${TRACKING}`,
  ]);
  const tip = (
    await git.need(["rev-parse", "--verify", `${TRACKING}^{commit}`])
  )
    .toString("utf8")
    .trim();
  const tree = await git.need(["ls-tree", "-z", tip]);
  const others: Buffer[] = [];
  let found: { mode: string; object: string } | null = null;
  for (let start = 0; start < tree.length; ) {
    const end = tree.indexOf(0, start) + 1;
    const entry = tree.subarray(start, end);
    start = end;
    // Byte for byte, so that a name that is not UTF-8 goes back as it came.
    const [about = "", name] = entry.toString("latin1").split("\t", 2);
    if (name !== `${BRANCH_JOURNAL}\0`) {
      others.push(entry);
      continue;
    }
    const [mode = "", , object = ""] = about.split(" ");
    found = { mode, object };
  }
  if (found !== null && !/^100(?:644|755)$/.test(found.mode)) {
    throw new Error(
      `${BRANCH_JOURNAL} on ${METRICS_BRANCH} is not a regular file`,
    );
  }
  return {
    tip,
    others: Buffer.concat(others),
    mode: found?.mode ?? "100644",
    text:
      found === null
        ? none
        : await git.need(["cat-file", "blob", found.object]),
  };
}

/** One commit for each record on top of the tip, the first without a parent when there is none. */
async function commitRecords(
  git: LimitedGit,
  at: BranchTip,
  records: readonly JournalRecord[],
): Promise<string> {
  let { tip, text } = at;
  for (const record of records) {
    // Nothing that is there is touched: a last line without its end gets one.
    const open = text.length > 0 && text[text.length - 1] !== 0x0a;
    text = Buffer.concat([
      text,
      Buffer.from(`${open ? "\n" : ""}${JSON.stringify(record)}\n`),
    ]);
    const blob = (
      await git.need(["hash-object", "-w", "--no-filters", "--stdin"], text)
    )
      .toString("utf8")
      .trim();
    const tree = (
      await git.need(
        ["mktree", "-z"],
        Buffer.concat([
          at.others,
          Buffer.from(`${at.mode} blob ${blob}\t${BRANCH_JOURNAL}\0`),
        ]),
      )
    )
      .toString("utf8")
      .trim();
    const commit = await git.need([
      "commit-tree",
      tree,
      ...(tip === null ? [] : ["-p", tip]),
      "-m",
      recordMessage(record),
    ]);
    tip = commit.toString("utf8").trim();
  }
  return tip as string;
}

/** `[skip ci]` keeps a workflow that starts on every push from starting for each record. */
export function recordMessage({ kind, attemptId }: JournalRecord): string {
  return `Record the ${kind} of attempt ${attemptId} [skip ci]`;
}

/**
 * Longer with each try, and by chance, so that two jobs do not meet again: before try n, (n - 1)
 * times 250 to 1000 ms. Ends at once when `signal` is aborted, so no timer outlives the limit.
 */
export async function randomPause(
  attempt: number,
  signal: AbortSignal,
): Promise<void> {
  try {
    await sleep((attempt - 1) * (250 + Math.random() * 750), undefined, {
      signal,
    });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/**
 * git calls that share one limit of time. Each runs as winch's other git calls do (the safety
 * options and the environment of src/git.ts, without a token) but in a process group of its own:
 * at the limit the whole group is killed, the helper that talks to the remote included.
 */
class LimitedGit {
  readonly #cwd: string;
  readonly #env: Record<string, string>;
  readonly #limitMs: number;
  readonly #ends: number;

  constructor(cwd: string, env: Env, limitMs: number) {
    this.#cwd = cwd;
    this.#env = gitEnv(env);
    this.#limitMs = limitMs;
    this.#ends = Date.now() + limitMs;
  }

  /** The output of git; throws with git's reason when it fails. */
  async need(args: readonly string[], input?: Buffer): Promise<Buffer> {
    const result = await this.run(args, input);
    if (result.ok) return result.stdout;
    throw new Error(result.why);
  }

  /** The pause, cut short where the limit is; neither timer outlives it. */
  async within(pause: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const end = new AbortController();
    try {
      await Promise.race([
        pause(end.signal),
        sleep(Math.max(0, this.#ends - Date.now()), undefined, {
          signal: end.signal,
        }).catch(() => {}),
      ]);
    } finally {
      end.abort();
    }
  }

  /** Runs git once; throws when the limit is reached, or git cannot be started. */
  run(
    args: readonly string[],
    input?: Buffer,
  ): Promise<{ ok: true; stdout: Buffer } | { ok: false; why: string }> {
    const left = this.#ends - Date.now();
    const late = () =>
      new Error(
        `git ${args[0]} was stopped, because the whole took longer than ${this.#limitMs / 1000} seconds`,
      );
    if (left <= 0) return Promise.reject(late());
    return new Promise((resolve, reject) => {
      const child = spawn("git", [...GIT_SAFETY, ...args], {
        cwd: this.#cwd,
        env: this.#env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      const timer = setTimeout(() => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {}
        // A process that left the group may hold the pipes open.
        child.stdout.destroy();
        child.stderr.destroy();
        reject(late());
      }, left);
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on("data", (chunk) => stdout.push(chunk));
      child.stderr.on("data", (chunk) => stderr.push(chunk));
      // git may end before it read its input; its exit says what went wrong.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve({ ok: true, stdout: Buffer.concat(stdout) });
          return;
        }
        const said = reasonOf(Buffer.concat(stderr).toString("utf8"));
        resolve({
          ok: false,
          why:
            said === ""
              ? `git ${args[0]} ended with ${code === null ? signal : `exit ${code}`}`
              : said,
        });
      });
    });
  }
}

/** git's words as one line, without its hints and without a credential in an address. */
export function reasonOf(stderr: string): string {
  return stderr
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("hint:"))
    .join(" ")
    .replace(/(\w:\/\/)[^\s/]*@/g, "$1");
}
