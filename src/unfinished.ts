import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readOwnFile, writeOwnFile } from "./files.ts";
import type { HandedFiles } from "./inputs.ts";
import { safeRef } from "./item-branch.ts";

// Between two attempts of a step that changes code, `checks.txt`, `failed-attempt.patch` and,
// for a fix, `review-check.txt` are kept in the git directory of the working tree, beside the
// trace of the record: no commit carries them, a checkout does not change them, and the agent's file tools do not write there
// (Claude Code's --restricted leaves writes to git files to a person). winch writes them only
// after it has killed what the agent and the checks started, and replaces whatever stands at
// their paths; it reads them only as regular files reached through real directories.

/** The files an unfinished attempt leaves for the next one. */
export const UNFINISHED_FILES = [
  "checks.txt",
  "failed-attempt.patch",
  "review-check.txt",
] as const;

/**
 * The text of an artifact refused because it names a path of the machine (#95), in the same
 * directory. It is for a person, so it is not among the files the next attempt is handed.
 */
export const REFUSED_ARTIFACT = "refused-artifact.txt";

/**
 * The directory, relative to the git directory, that holds what an unfinished attempt left for
 * the next attempt of the same step at the same place: the same phase, or the same round.
 */
export function unfinishedDir(
  ref: string,
  step: string,
  phase: number | null,
  round: number | null,
): string {
  const at =
    phase !== null ? `-${phase}` : round !== null ? `-round-${round}` : "";
  return `winch/unfinished/${safeRef(ref)}/${step}${at}`;
}

/** What the last unfinished attempt left, by input file name; nothing that is not winch's. */
export function readUnfinished(gitDir: string, dir: string): HandedFiles {
  const files: HandedFiles = {};
  for (const name of UNFINISHED_FILES) {
    const content = readOwnFile(gitDir, `${dir}/${name}`);
    if (content !== null) files[name] = content;
  }
  return files;
}

/**
 * Removes what an earlier attempt left. Nothing is removed through a link on the way: a
 * directory there that is not a real one holds nothing of winch's, and reading refuses it.
 */
export function clearUnfinished(gitDir: string, dir: string): void {
  let path = gitDir;
  for (const part of dir.split("/").slice(0, -1)) {
    path = join(path, part);
    try {
      if (!lstatSync(path).isDirectory()) return;
    } catch {
      return;
    }
  }
  // rm does not follow a link, neither at the path nor inside the directory.
  rmSync(join(gitDir, dir), { recursive: true, force: true });
}

/** Replaces what an earlier attempt left with these files. Throws when one cannot be written. */
export function keepUnfinished(
  gitDir: string,
  dir: string,
  files: HandedFiles,
): void {
  clearUnfinished(gitDir, dir);
  for (const name of UNFINISHED_FILES) {
    const content = files[name];
    if (content !== undefined) {
      writeOwnFile(gitDir, `${dir}/${name}`, content, { repair: true });
    }
  }
}
