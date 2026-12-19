import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// winch's own files (the requirements file, the execution record, the metrics journal) live
// in a working tree an agent writes and a pushed branch fills, so a link can stand anywhere on
// the way to them. winch writes them only along real directories and never through a link or
// into an inode it did not create.

export class OwnFileError extends Error {
  override name = "OwnFileError";
}

type Stat = Stats;

function statOrNull(path: string): Stat | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Why `rel` (relative to `root`, `/`-separated) cannot be written safely: a component on the
 * way that is a symbolic link or not a directory, or a file that is neither regular nor absent.
 * Null when every directory on the way is real or absent and the file is regular or absent.
 */
export function ownPathProblem(root: string, rel: string): string | null {
  const parts = rel.split("/");
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const shown = parts.slice(0, index + 1).join("/");
    const stat = statOrNull(path);
    if (stat === null) return null;
    if (stat.isSymbolicLink()) return `${shown} is a symbolic link`;
    const last = index === parts.length - 1;
    if (!last && !stat.isDirectory()) return `${shown} is not a directory`;
    if (last && !stat.isFile()) return `${shown} is not a regular file`;
  }
  return null;
}

/**
 * Writes `content` to `rel` under `root`: through real directories only, into a new file that
 * replaces the old one by rename, so neither a link nor another hard link of the old file is
 * written through. With `repair`, whatever stands at the path or on the way to it and is not
 * what belongs there (a symbolic link, a file in place of a directory, a directory, FIFO or
 * socket in place of the file) is removed, never followed, and a real directory or file takes
 * its place; the removed paths are returned. Without `repair` it is an OwnFileError.
 */
export function writeOwnFile(
  root: string,
  rel: string,
  content: string | Buffer,
  options: { repair?: boolean } = {},
): string[] {
  const parts = rel.split("/");
  const removed: string[] = [];
  const repair = options.repair === true;
  let dir = root;
  for (const [index, part] of parts.slice(0, -1).entries()) {
    dir = join(dir, part);
    const shown = parts.slice(0, index + 1).join("/");
    let stat = statOrNull(dir);
    if (stat !== null && !stat.isDirectory() && repair) {
      // lstat saw no directory, so this unlinks the entry itself and never what a link names.
      unlinkSync(dir);
      removed.push(shown);
      stat = null;
    }
    if (stat === null) {
      mkdirSync(dir);
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new OwnFileError(`${shown} is a symbolic link`);
    }
    if (!stat.isDirectory()) {
      throw new OwnFileError(`${shown} is not a directory`);
    }
  }
  const name = parts[parts.length - 1] ?? "";
  const path = join(dir, name);
  const stat = statOrNull(path);
  if (stat !== null && !stat.isFile() && repair) {
    // rm does not follow a symbolic link, neither at the path nor inside a directory.
    rmSync(path, { recursive: true, force: true });
    removed.push(rel);
  } else if (stat?.isSymbolicLink()) {
    throw new OwnFileError(`${rel} is a symbolic link`);
  } else if (stat !== null && !stat.isFile()) {
    throw new OwnFileError(`${rel} is not a regular file`);
  }
  const temporary = join(
    dir,
    `.${name}.winch-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return removed;
}

/** The bytes of `rel` when it is a regular file reached through real directories; else null. */
export function readOwnFile(root: string, rel: string): Buffer | null {
  if (ownPathProblem(root, rel) !== null) return null;
  const path = join(root, rel);
  if (statOrNull(path) === null) return null;
  return readFileSync(path);
}

/**
 * Opens a file without following a link in its last component and reads it from the open
 * descriptor, so the bytes are those of the file the status describes.
 */
export function readRegularFile(
  path: string | Buffer,
): { content: Buffer; links: number } | { problem: "link" | "not-file" } {
  let fd: number;
  try {
    // Non-blocking, so a FIFO the agent left in place of the file cannot stall winch.
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      return { problem: "link" };
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { problem: "not-file" };
    return { content: readFileSync(fd), links: stat.nlink };
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether `rel` is still what winch wrote: reached through real directories, a regular file
 * with no other hard link, holding `content`.
 */
export function ownFileIntact(
  root: string,
  rel: string,
  content: Buffer,
): boolean {
  if (ownPathProblem(root, rel) !== null) return false;
  try {
    const read = readRegularFile(join(root, rel));
    return (
      "content" in read && read.links === 1 && read.content.equals(content)
    );
  } catch {
    return false;
  }
}
