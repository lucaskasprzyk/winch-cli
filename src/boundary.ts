import { isUtf8 } from "node:buffer";
import { posix } from "node:path";
import { withoutDecisionLines } from "./plan-review.ts";
import { RESERVED_PLACES, type StepRules } from "./steps.ts";

/** What stands at a changed path in the working tree after the agent, as the boundary sees it. */
export type Standing =
  | { kind: "absent" }
  | { kind: "file" }
  | { kind: "link"; target: string }
  /** A directory git lists as one path: a submodule, or a repository of its own inside. */
  | { kind: "directory" }
  | { kind: "other"; what: string };

/** One path the agent changed, as git reports it, and what stands there now. */
export interface BoundaryPath {
  /** Relative to the repository root, with `/` separators. */
  path: string;
  /** Whether git's bytes for the name are UTF-8, so `path` is the name exactly. */
  utf8: boolean;
  standing: Standing;
}

/** Where the step's boundary lies for one attempt. */
export interface BoundaryAt {
  rules: StepRules;
  /** The item folder, relative to the repository root, with `/` separators. */
  itemDir: string;
  phase: number | null;
}

/**
 * Whether the agent may change `path`: `yes`, `decisions` when only its `Decision:` lines may
 * change (the caller compares the two texts), or why not. A path is compared as text, the way
 * git names it, and the reserved places are prefixes: a path that is one of them, lies below
 * one, or stands on the way to one (`.github` for `.github/workflows/`) is outside every
 * boundary, because a file or a link there would stand where the reserved place is.
 */
export function allowance(
  path: string,
  at: BoundaryAt,
): "yes" | "decisions" | { why: string } {
  const own = `${at.itemDir}/`;
  if (path.startsWith(own)) {
    const name = path.slice(own.length);
    if (itemFiles(at).includes(name)) return "yes";
    if (at.rules.decisionLines.includes(name)) return "decisions";
    return { why: `the step may change only ${mayChange(at)}` };
  }
  const reserved = reservedPlace(path);
  if (reserved !== null) {
    const folded = foldCase(path);
    return {
      why:
        folded.startsWith(reserved) || `${folded}/` === reserved
          ? `it is in the reserved place ${reserved}`
          : `it stands on the way to the reserved place ${reserved}`,
    };
  }
  if (path === at.itemDir || at.itemDir.startsWith(`${path}/`)) {
    return { why: `it stands on the way to the item folder ${at.itemDir}` };
  }
  if (at.rules.code) return "yes";
  return { why: `the step may change only ${mayChange(at)}` };
}

/**
 * The reserved place `path` is, lies in, or stands on the way to; null when none. Letter case
 * does not count, on every file system, also for a letter outside ASCII that folds to a letter
 * of a reserved name: where the file system does not tell case apart, `.CLAUDE/x` and
 * `.agentſ/x` are `.claude/x` and `.agents/x`, and a rule that holds only on some machines
 * holds on none.
 */
export function reservedPlace(path: string): string | null {
  return coveringEntry(path, RESERVED_PLACES);
}

/**
 * The first entry of `entries` that covers `path`, as the list writes it; null when none does.
 * An entry is a whole file or directory, with or without one `/` at its end, relative to the
 * repository root. It covers the path that is the entry, a path below it, and a name on the way
 * to it (`.github` for `.github/workflows/`). Letter case does not count, as `reservedPlace`
 * explains, for the entry and for the path.
 */
export function coveringEntry(
  path: string,
  entries: readonly string[],
): string | null {
  const folded = foldCase(path);
  for (const entry of entries) {
    const bare = foldCase(entry.endsWith("/") ? entry.slice(0, -1) : entry);
    if (
      folded === bare ||
      folded.startsWith(`${bare}/`) ||
      bare.startsWith(`${folded}/`)
    )
      return entry;
  }
  return null;
}

/**
 * Each character in upper case and then in lower case, so that a letter a file system folds to
 * a letter of a reserved name counts as that letter: `ſ` (long s) is `s`, `K` (Kelvin sign) `k`.
 */
function foldCase(path: string): string {
  return Array.from(path, (c) => c.toUpperCase().toLowerCase()).join("");
}

/**
 * The paths that lie outside the boundary, each with why; an empty list when all lie inside.
 * Beyond `allowance`, a name that is not UTF-8, a directory git lists as one path and anything
 * that is neither a file nor a link are outside, because winch commits only files and links it
 * can name and has read. A link is inside only when the path it names, taken from the link's
 * own directory without following any other link, lies inside the repository and inside the
 * boundary too, and is not a directory on the way to a reserved place: a link put where a file
 * or a directory was would let a later write through it reach that place. `decisionsOk` answers
 * for a path of `decisionLines`.
 */
export function outOfBounds(
  changes: readonly BoundaryPath[],
  at: BoundaryAt,
  decisionsOk: (path: string) => string | null,
): { path: string; why: string }[] {
  const out: { path: string; why: string }[] = [];
  for (const change of changes) {
    const why = whyOutside(change, at, decisionsOk);
    if (why !== null) out.push({ path: change.path, why });
  }
  return out;
}

function whyOutside(
  change: BoundaryPath,
  at: BoundaryAt,
  decisionsOk: (path: string) => string | null,
): string | null {
  if (!change.utf8) return "its name is not UTF-8";
  const allowed = allowance(change.path, at);
  if (typeof allowed === "object") return allowed.why;
  const { standing } = change;
  if (standing.kind === "directory") {
    return "it is a directory git does not track file by file (a submodule or a repository of its own)";
  }
  if (standing.kind === "other") return `it is ${standing.what}`;
  if (allowed === "decisions") {
    if (standing.kind !== "file") {
      return `only its Decision: lines may change, and it is ${standing.kind === "absent" ? "gone" : "a symbolic link now"}`;
    }
    return decisionsOk(change.path);
  }
  if (standing.kind !== "link") return null;
  return linkProblem(change.path, standing.target, at);
}

function linkProblem(
  path: string,
  target: string,
  at: BoundaryAt,
): string | null {
  if (posix.isAbsolute(target) || /^[A-Za-z]:/.test(target)) {
    return `it is a symbolic link to the absolute path ${target}`;
  }
  // A trailing slash names the same directory: `../.github/` stands on the way to a place too.
  const named = posix
    .normalize(posix.join(posix.dirname(path), target))
    .replace(/\/+$/, "");
  if (named === ".." || named.startsWith("../")) {
    return `it is a symbolic link out of the repository (${target})`;
  }
  if (named === "." || named === "") {
    return "it is a symbolic link to the repository root";
  }
  const allowed = allowance(named, at);
  if (allowed !== "yes") {
    return `it is a symbolic link to ${named}, which the step may not change`;
  }
  return null;
}

/** The item files of the row for this attempt, with `{phase}` filled in. */
export function itemFiles(at: BoundaryAt): string[] {
  return at.rules.itemFiles.flatMap((file) =>
    file.includes("{phase}")
      ? at.phase === null
        ? []
        : [file.replaceAll("{phase}", String(at.phase))]
      : [file],
  );
}

/** What the step may change, in words. */
export function mayChange(at: BoundaryAt): string {
  const files = [
    ...itemFiles(at).map((file) => `${at.itemDir}/${file}`),
    ...at.rules.decisionLines.map(
      (file) => `the Decision: lines of ${at.itemDir}/${file}`,
    ),
  ];
  if (at.rules.code) {
    files.unshift("files outside .winch/ and the reserved places");
  }
  return files.length === 0 ? "nothing" : files.join(", ");
}

/**
 * Why `after` changes more of `before` than its `Decision:` lines, or null when it does not:
 * the two texts must be equal, byte for byte, once every `Decision:` line is taken out of both,
 * but for the line ending a fix adds to a last line that had none.
 * A `Decision:` line is one the reader of a review takes for one (`isDecisionLine()` in
 * `src/plan-review.ts`): a line indented four spaces or inside a fenced code block is the
 * reviewer's text, which the fix may not change (#46).
 */
export function decisionsOnly(
  path: string,
  before: Buffer | null,
  after: Buffer,
): string | null {
  if (!isUtf8(after) || (before !== null && !isUtf8(before))) {
    return before?.equals(after)
      ? null
      : `the step may change only the Decision: lines of ${path}, and it is not UTF-8 text`;
  }
  const rest = (content: Buffer | null) =>
    content === null ? "" : withoutDecisionLines(content.toString("utf8"));
  if (
    before === null &&
    !rest(after)
      .split("\n")
      .every((l) => l === "")
  ) {
    return `${path} did not exist before, and the step may only add Decision: lines to it`;
  }
  if (before === null) return null;
  const was = rest(before);
  const is = rest(after);
  // A file that does not end with a line ending gets one when the fix answers its last finding
  // on a line after it: that line ending is all the fix may add besides its lines.
  return was === is ||
    (!was.endsWith("\n") && (is === `${was}\n` || is === `${was}\r\n`))
    ? null
    : `the step may change only the Decision: lines of ${path}, and it changed others`;
}
