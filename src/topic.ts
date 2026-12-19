import { randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { readBlock, stampBlock } from "./block.ts";
import { ownPathProblem } from "./files.ts";

// A topic: the folder of files that comes before an item (docs/glossary.md, "topic"). Only this
// module knows where a topic lies and how its files are named. A file of a topic is written once:
// a later decision is the next file, so what was said and chosen stays as it was.

/** The kinds of a topic's files. */
export const TOPIC_KINDS = [
  "source",
  "proposal",
  "choice",
  "item",
  "publishing",
  "published",
] as const;
export type TopicKind = (typeof TOPIC_KINDS)[number];

/** Where topics lie. The directories are relative to the clone, `/`-separated. */
export interface TopicPlace {
  repoDir: string;
  /** `.winch/topics` when left out. */
  topics?: string;
  /** The directory of finished topics, `.winch/topics-archive` when left out. */
  archive?: string;
  /** The repository commits its topics: no `.gitignore` is written. False when left out. */
  commit?: boolean;
}

/** One numbered file of a topic, named `<date>-<number>-<kind>.md`. */
export interface TopicFile {
  name: string;
  /** Relative to the clone. */
  path: string;
  date: string;
  number: number;
  kind: TopicKind;
}

export interface Topic {
  /** Relative to the clone; it may not be there yet. */
  folder: string;
  /** In the order of their numbers. */
  files: TopicFile[];
  /** The names of the other regular files, which a person put there. */
  attachments: string[];
  /** Nothing but winch's own traces lies there, so a mistyped name shows as a new topic. */
  isNew: boolean;
}

/** A refusal; the message is the reason alone. */
export class TopicError extends Error {
  override name = "TopicError";
}

const TOPIC_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FILE_NAME = new RegExp(
  `^(\\d{4}-\\d{2}-\\d{2})-([1-9]\\d*)-(${TOPIC_KINDS.join("|")})\\.md$`,
);
/** A name that says it is a numbered file, so one that is no FILE_NAME is a slip. */
const NUMBERED = /^\d{4}-\d{2}-\d{2}-\d+-.*\.md$/s;
const IGNORE_FILE = ".gitignore";
/** What `create()` leaves when the process is killed inside it. */
const TEMPORARY = /^\..+\.winch-[0-9a-f]{12}$/s;

/** The topic as it lies in the clone now. Writes nothing. */
export function readTopic(place: TopicPlace, topic: string): Topic {
  const folder = folderOf(place, topic);
  const read: Topic = { folder, files: [], attachments: [], isNew: true };
  if (!stands(place.repoDir, folder)) return read;
  const entries = readdirSync(join(place.repoDir, folder), {
    withFileTypes: true,
  }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const { name } = entry;
    if (entry.isFile() && (name === IGNORE_FILE || TEMPORARY.test(name))) {
      continue;
    }
    read.isNew = false;
    if (NUMBERED.test(name)) {
      read.files.push(numberedFile(place.repoDir, folder, name));
    } else if (entry.isFile()) {
      read.attachments.push(name);
    }
  }
  // The sort is stable, so two files with one number stay in the order of their names.
  read.files.sort((a, b) => a.number - b.number);
  for (const [index, file] of read.files.entries()) {
    const next = read.files[index + 1];
    if (next?.number === file.number) {
      throw new TopicError(
        `topic ${topic} has two files numbered ${file.number}: ${file.name}, ${next.name}; rename the later one`,
      );
    }
  }
  return read;
}

/** The latest of a kind among a topic's files, which are in the order of their numbers. */
export function latestOf(
  files: readonly TopicFile[],
  kind: TopicKind,
): TopicFile | null {
  return files.filter((file) => file.kind === kind).at(-1) ?? null;
}

/** The name of the next file of a topic that holds `files`. */
export function nextName(
  files: readonly TopicFile[],
  kind: TopicKind,
  at: Date,
): string {
  const last = files.at(-1);
  const number = (last?.number ?? 0) + 1;
  if (last !== undefined && !canBeFollowed(number)) throw tooLarge(last.path);
  return `${dayOf(at)}-${number}-${kind}.md`;
}

/**
 * Writes the next file of a topic, which is made when it is not there. `isNew` says how the topic
 * was before.
 */
export function addFile(
  place: TopicPlace,
  topic: string,
  kind: TopicKind,
  at: Date,
  content: Buffer | string,
): { file: TopicFile; isNew: boolean } {
  const { folder, files, isNew } = readTopic(place, topic);
  const name = nextName(files, kind, at);
  const file = numberedFile(place.repoDir, folder, name);
  if (place.commit !== true) {
    // Before every file, not only with the folder: a process killed in between, or a person who
    // made the folder, leaves one that git would show. One that is there stays as it is.
    create(place.repoDir, `${folder}/${IGNORE_FILE}`, "*\n");
  }
  writeNew(place.repoDir, file.path, content);
  return { file, isNew };
}

/**
 * Writes a file that is not there yet, whole or not at all, and refuses when anything stands at
 * `path` (relative to `repoDir`) or when the way to it is not made of real directories.
 */
export function writeNew(
  repoDir: string,
  path: string,
  content: Buffer | string,
): void {
  if (!create(repoDir, path, content)) {
    throw new TopicError(`${path} exists already`);
  }
}

/** Keeps the words somebody brought, byte for byte, as the next file of the topic. */
export function addSource(
  place: TopicPlace,
  topic: string,
  from: string,
  at: Date,
  words: Buffer,
): { file: TopicFile; isNew: boolean } {
  if (from.trim() === "") {
    throw new TopicError("the source names nobody: say who brought the words");
  }
  // Bytes that are not UTF-8 decode to U+FFFD, which is not white space, so they count as words.
  if (words.toString("utf8").trim() === "") {
    throw new TopicError("the source holds no words");
  }
  const content = Buffer.concat([sourceBlock(from, at.toISOString()), words]);
  return addFile(place, topic, "source", at, content);
}

/**
 * Who brought a source, when, and the words. `name` is for the reason. Only the block exactly as
 * winch writes it is taken: that is what tells where the words start, whatever they start with.
 */
export function readSource(
  name: string,
  bytes: Buffer,
): { from: string; at: string; words: Buffer } {
  // One character for each byte, so words that are not UTF-8 cannot disturb the block.
  const fields = readBlock(bytes.toString("latin1"));
  const from = jsonString(
    Buffer.from(fields?.get("from") ?? "", "latin1").toString("utf8"),
  );
  const at = fields?.get("at") ?? "";
  if (from !== null && isMoment(at)) {
    const block = sourceBlock(from, at);
    if (bytes.subarray(0, block.length).equals(block)) {
      return { from, at, words: bytes.subarray(block.length) };
    }
  }
  throw new TopicError(
    `${name} does not start with the block winch writes into a source`,
  );
}

/** The folder of a topic that can be gone on with, from the clone's root. */
function folderOf(place: TopicPlace, topic: string): string {
  if (!TOPIC_NAME.test(topic)) {
    throw new TopicError(
      `"${topic}" is not a topic name: use lower-case letters, digits and single hyphens`,
    );
  }
  const { repoDir } = place;
  const folder = `${place.topics ?? ".winch/topics"}/${topic}`;
  const archived = `${place.archive ?? ".winch/topics-archive"}/${topic}`;
  for (const path of [folder, archived]) {
    // ownPathProblem() takes the last part for a file, so it is asked about one in the folder.
    const problem = ownPathProblem(repoDir, `${path}/${IGNORE_FILE}`);
    if (problem !== null) throw new TopicError(problem);
  }
  if (stands(repoDir, archived)) {
    throw new TopicError(
      stands(repoDir, folder)
        ? `topic ${topic} lies in ${folder} and in ${archived}; keep one`
        : `topic ${topic} is finished and lies in ${archived}; move the folder back to go on with it, or choose another name`,
    );
  }
  return folder;
}

function stands(repoDir: string, path: string): boolean {
  return (
    lstatSync(join(repoDir, path), { throwIfNoEntry: false }) !== undefined
  );
}

/** The file a name that starts as a numbered one stands for, or the reason it cannot be one. */
function numberedFile(
  repoDir: string,
  folder: string,
  name: string,
): TopicFile {
  const path = `${folder}/${name}`;
  const match = FILE_NAME.exec(name);
  const [, date = "", digits = "", kind] = match ?? [];
  if (match === null || !isMoment(`${date}T00:00:00.000Z`)) {
    throw new TopicError(
      `${path} is not a name of a topic's file: correct it to <date>-<n>-<kind>.md (a day that exists, a number without leading zeros, one of ${TOPIC_KINDS.join(", ")}), or give the file a name that does not start as a numbered one`,
    );
  }
  const number = Number(digits);
  if (!canBeFollowed(number)) throw tooLarge(path);
  const problem = ownPathProblem(repoDir, path);
  if (problem !== null) throw new TopicError(problem);
  return { name, path, date, number, kind: kind as TopicKind };
}

/** Whether the number and the one after it are exact, so that a next file can be named. */
function canBeFollowed(number: number): boolean {
  return Number.isSafeInteger(number + 1);
}

function tooLarge(path: string): TopicError {
  return new TopicError(
    `${path} has a number too large to count on from; give it the number after the file before it`,
  );
}

/**
 * Makes the directories on the way to `path`, one at a time: `recursive` would go through a link
 * that another process puts where a directory was missing. Whatever stands on the way, from
 * before or since a moment ago, makes `mkdirSync()` fail and is looked at then.
 */
function makeWay(repoDir: string, path: string): void {
  let directory = repoDir;
  for (const part of dirname(path).split("/")) {
    directory = join(directory, part);
    try {
      mkdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const problem = ownPathProblem(repoDir, path);
      if (problem !== null) throw new TopicError(problem);
    }
  }
}

/**
 * Puts a new file at `path`; false, with nothing changed, when something stands there.
 * `writeOwnFile()` renames over a file, and a rename cannot refuse. A hard link can: it never
 * replaces or follows what has the name, and it gives the name to a file that is whole.
 */
function create(
  repoDir: string,
  path: string,
  content: Buffer | string,
): boolean {
  makeWay(repoDir, path);
  const full = join(repoDir, path);
  const temporary = join(
    dirname(full),
    `.${basename(full)}.winch-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    linkSync(temporary, full);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

function sourceBlock(from: string, at: string): Buffer {
  const fields = [
    ["from", JSON.stringify(from)],
    ["at", at],
  ] as const;
  return Buffer.from(stampBlock("", fields));
}

function jsonString(text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/** Whether `text` is a moment that exists, written as `toISOString()` writes it. */
function isMoment(text: string): boolean {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text;
}

function dayOf(at: Date): string {
  return at.toISOString().slice(0, 10);
}
