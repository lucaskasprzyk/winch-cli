// The paths of the machine a run runs on, kept out of what winch publishes (#95): where the clone
// and the home directory are, the one replacement that takes them out of a text, and the check
// that looks for what is left. docs/architecture.md, "Paths of the machine", has the rules.

import { isUtf8 } from "node:buffer";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { CommentContent } from "./content/model.ts";
import type { Env } from "./git.ts";

/** Each directory by every absolute path winch knows for it, the longest first, none ending in `/`. */
export interface MachinePaths {
  clone: readonly string[];
  /** Empty when `HOME` is unset, empty, not absolute or `/`. */
  home: readonly string[];
}

/** A text with the machine's paths taken out of it: `replaceMachinePaths()`, bound to the paths. */
export type Relative = (text: string) => string;

/**
 * The clone and the home directory as the texts of a run may write them: as git reports the
 * clone and as `HOME` says, both with their links resolved, and through a link: the way winch
 * was started in the clone (`cwd`, `PWD`), and the clone reached from `HOME` as it is written.
 */
export function machinePaths(
  repoDir: string,
  cwd: string,
  env: Env,
): MachinePaths {
  const home = env.HOME === undefined ? null : directory(env.HOME);
  const realHome = home === null ? null : resolved(home);
  const realClone = resolved(repoDir);
  const clone = [repoDir, realClone];
  for (const start of [cwd, env.PWD ?? ""]) {
    if (!isAbsolute(start)) continue;
    // A PWD another program left behind names no directory of this clone, so it adds nothing.
    for (let dir = normalize(start); dir !== dirname(dir); dir = dirname(dir)) {
      if (resolved(dir) === realClone) clone.push(dir);
    }
  }
  if (home !== null && realHome !== null) {
    const inside = relative(realHome, realClone);
    if (inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`)) {
      clone.push(join(home, inside));
    }
  }
  return {
    clone: distinct(clone),
    home: home === null ? [] : distinct([home, realHome ?? home]),
  };
}

/** An absolute directory without a `/` at its end, or null for `/` and a path that is not absolute. */
function directory(path: string): string | null {
  if (!isAbsolute(path)) return null;
  const clean = normalize(path).replace(/\/+$/, "");
  return clean === "" ? null : clean;
}

function resolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function distinct(paths: readonly string[]): string[] {
  // macOS keeps a name with an accent in one Unicode form and its tools print the other.
  const clean = paths
    .map(directory)
    .filter((path) => path !== null)
    .flatMap((path) => [path, path.normalize("NFC"), path.normalize("NFD")]);
  return [...new Set(clean)].sort((a, b) => b.length - a.length);
}

const LETTER = "\\p{L}\\p{N}\\p{M}";
/** What a path goes on with; anything else (white space, a quote, `:`, `,`, `=`, a bracket) ends it. */
const PATH = `[/${LETTER}._+@%~-]`;
const HOST = `[${LETTER}.:@_+%-]*`;

/**
 * The start of an absolute path: no name, `/`, `.` or `~` before it that makes it the middle of a
 * longer one. Let through are a compiler's option (`-I/home/al`), an escape of a quoted string
 * (`\n/home/al`) and Markdown's `~~`.
 */
const BEGINS = `(?=/)(?:(?<![/.~]|[${LETTER}][-_]*)|(?<=(?<![${LETTER}/])-[A-Za-z])|(?<=\\\\[nrt])|(?<=~~))`;

/** Two other ways to the same directory: Vite's, which is kept, and macOS's data volume. */
const VITE = "/@fs";
const VOLUME = "/System/Volumes/Data";

/**
 * What may stand between the text and the directory: `file://` with or without a host, another
 * scheme, `/@fs`, or `/` too many.
 */
const LEAD = `(?:file://${HOST}/*|(?<scheme>(?<=[A-Za-z0-9+.-])://(?<host>${HOST})/*)|(?<vite>${VITE})/*|(?<!/)/+)?(?:${VOLUME}/*)?`;

/** Where LEAD ends in a form that no relative path and no name has. */
const AFTER_LEAD = `(?<=${VITE}/*|${VOLUME}/*|://(?:file)?/*|file://${HOST}/*)`;

/**
 * Not the `//` of an address whose host is a name: what follows is no path of a file system
 * (`webpack://@scope/pkg`). After `file://<host>` and `vscode://file` it is one.
 */
const NO_HOST = "(?!(?<=[A-Za-z0-9+.-]:)(?<!file:)//(?!/|file/))";

/** A test runner's progress dots; one or two begin a relative path (`./src/app`, `../src/app`). */
const PROGRESS = "(?<=\\.{3})";

/**
 * What stands after a path: not the rest of a longer name (`/Users/alice`, `/Users/al.old` and
 * `/Users/al-/x` after `/Users/al`). Other punctuation ends a sentence, not a name.
 */
const ENDS = `(?![-_.+@~%]*[${LETTER}]|[-_.+@~%]+/)`;

/**
 * The `/` between the clone's path and a path inside it; not one that only punctuation follows,
 * like the end of a sentence or of emphasis (`**<clone>/**`), where the clone itself is meant.
 */
const INSIDE = "/+(?!/|[-*_?!.~+]*(?:[\\s\"'`)\\]}>,;:|\\\\…]|$))";

const patterns = new WeakMap<MachinePaths, RegExp | null>();

/**
 * The places where a text names one of the directories, the clone before the home directory that
 * may hold it. The replacement and the check share this definition of a path, on purpose: a
 * check with another one would stop a run on a text the replacement leaves as it is, for good.
 *
 * A directory that carries the user's name counts whatever stands before it, because a path that
 * was published cannot be taken back; every other directory only where a path begins, because
 * `src/app` is also a part of many relative paths. The expression reads a web address, and
 * another absolute path, as one piece that names nothing (neither group matched): so what is
 * inside one is left alone, and no place looks back over the text before it. A piece ends before
 * a prefix that leads to the directory itself, and a path's also before `/..` and the directory.
 */
function pattern(paths: MachinePaths): RegExp | null {
  const known = patterns.get(paths);
  if (known !== undefined) return known;
  const segments = (root: string) => root.split("/").length - 1;
  const named = paths.home.filter((root) => segments(root) >= 2);
  const expression = (root: string) => {
    const literal = root
      .slice(1)
      .split("/")
      .map((name) => `/${name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`)
      .join("/*");
    if (named.some((home) => root === home || root.startsWith(`${home}/`))) {
      return literal;
    }
    return `(?=${literal})(?:${BEGINS}|${AFTER_LEAD}|${PROGRESS})${literal}`;
  };
  const any = (roots: readonly string[]) =>
    roots.length === 0 ? "(?!)" : roots.map(expression).join("|");
  const clone = any(paths.clone);
  const home = any(paths.home);
  const directory = `(?:${clone}|${home})${ENDS}`;
  const prefixed = `(?:${VITE}/*(?:${VOLUME}/*)?|${VOLUME}/*)${directory}`;
  const piece = `(?:(?!${prefixed}|/\\.\\./*${directory})${PATH})`;
  // A program that joins its directory and an absolute path prints the two in a row: the `/` after
  // the clone then begins the second one, which would pass for a path in the clone without it.
  const joined = `/*(?:${any(named)})${ENDS}`;
  const root = `(?:(?<clone>${clone})${ENDS}(?:(?!${joined})${INSIDE})?|(?<home>${home})${ENDS}(?<rest>${piece}*))`;
  const found =
    paths.clone.length === 0 && paths.home.length === 0
      ? null
      : new RegExp(
          [
            `https?://${HOST}(?:(?!${prefixed})${PATH})*`,
            `${LEAD}${root}`,
            `(?<!~)~(?=/)${piece}+`,
            `${BEGINS}${NO_HOST}${piece}+`,
          ].join("|"),
          "gu",
        );
  patterns.set(paths, found);
  return found;
}

/** Before the clone's path: an option or an escape that reads well with a path right after it. */
const JOINS = new RegExp(`(?:^|[^${LETTER}/])-[A-Za-z]$|\\\\[nrt]$`, "u");
const ENDS_IN_NAME = new RegExp(`[${LETTER}.]$`, "u");

/**
 * What of the text before a directory stays before its short form. A path from the repository
 * root has no `/` at its start, so after a name or a dot a space keeps the two apart (`.` and
 * `a.ts` would read `.a.ts`); one also keeps `~~` and `~` from becoming a fence. After a prefix
 * that stays, `./` does it: in `sqlite:///app/a.db` the path would be an absolute one again.
 */
function kept(text: string, match: RegExpMatchArray): string {
  const { scheme, host, vite, clone } = match.groups ?? {};
  const prefix =
    vite !== undefined
      ? `${vite}/`
      : scheme !== undefined && host !== ""
        ? `://${host}/`
        : scheme;
  if (prefix !== undefined) {
    const inside = clone !== undefined && match[0].endsWith("/");
    return inside ? `${prefix}./` : prefix;
  }
  const at = match.index ?? 0;
  const before = text.slice(Math.max(0, at - 3), at);
  if (clone === undefined) return before.endsWith("~") ? " " : "";
  return ENDS_IN_NAME.test(before) && !JOINS.test(before) ? " " : "";
}

/**
 * How often the replacement goes over its own result. A path taken out can bring together the
 * parts of another one; texts that need more than a few passes are made for it, and without a
 * bound one could take as many passes as it has paths.
 */
const PASSES = 10;

/**
 * The one replacement: each path inside the clone as a path from the repository root (the root
 * itself as `.`), each other path under the home directory as `~/…`, a `file://` before either
 * taken away and another scheme kept; everything else, other absolute paths included, as it is.
 * The check finds nothing in what it returns, unless a text needs more than `PASSES` passes: then
 * the check refuses it.
 */
export function replaceMachinePaths(text: string, paths: MachinePaths): string {
  const found = pattern(paths);
  if (found === null) return text;
  let result = text;
  for (let pass = 0; pass < PASSES; pass += 1) {
    const before = result;
    result = replacedOnce(before, found);
    if (result === before) break;
  }
  return result;
}

function replacedOnce(text: string, found: RegExp): string {
  let result = "";
  let from = 0;
  for (const match of text.matchAll(found)) {
    const { clone, home, rest } = match.groups ?? {};
    if (clone === undefined && home === undefined) continue;
    result += text.slice(from, match.index) + kept(text, match);
    from = match.index + match[0].length;
    if (clone === undefined) result += `~${rest}`;
    // The match ends with the `/` before a path inside the clone, or with the clone's own name.
    else if (!match[0].endsWith("/")) result += ".";
  }
  return result + text.slice(from);
}

/** A file's bytes with `relative` applied; the same buffer when nothing changed or it is no text. */
export function relativeBytes(content: Buffer, relative: Relative): Buffer {
  if (!isUtf8(content)) return content;
  const text = content.toString("utf8");
  const changed = relative(text);
  return changed === text ? content : Buffer.from(changed);
}

/** Comment content with `relative` applied to every string of it. */
export function relativeContent<Content extends CommentContent>(
  content: Content,
  relative: Relative,
): Content {
  return {
    ...content,
    title: relative(content.title),
    fields: content.fields.map(({ name, value }) => ({
      name: relative(name),
      value: relative(value),
    })),
    sections: content.sections.map((section) => ({
      ...section,
      heading: relative(section.heading),
      lines: section.lines.map(relative),
      ...(section.table === undefined
        ? {}
        : {
            table: {
              columns: section.table.columns.map(relative),
              rows: section.table.rows.map((row) => row.map(relative)),
            },
          }),
    })),
  };
}

/** A line the check found, by its number from 1 and what it holds; never the path itself. */
export interface MachinePathLine {
  line: number;
  what: string;
}

const CLONE = "the path of this clone";
const HOME = "the home directory";

/** The check: the lines of a text that still name the clone or the home directory. */
export function findMachinePaths(
  text: string,
  paths: MachinePaths,
): MachinePathLine[] {
  const found = pattern(paths);
  if (found === null) return [];
  const lines: MachinePathLine[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    const held = [...line.matchAll(found)].flatMap(({ groups }) =>
      groups?.clone !== undefined
        ? [CLONE]
        : groups?.home !== undefined
          ? [HOME]
          : [],
    );
    if (held.length > 0) {
      lines.push({ line: index + 1, what: [...new Set(held)].join(" and ") });
    }
  }
  return lines;
}

/** How many lines a message names; the rest is counted. */
const NAMED = 5;

/** The lines found, each already said as `<file>:<line> holds <what>`, as one sentence's part. */
export function machinePathText(places: readonly string[]): string {
  const more = places.length - NAMED;
  return `${places.slice(0, NAMED).join(", ")}${more > 0 ? ` and ${more} more ${more === 1 ? "line" : "lines"}` : ""} (not repeated here)`;
}

/** The lines of a file the check found, as `machinePathText()` takes them. */
export function machinePathPlaces(
  file: string,
  text: string,
  paths: MachinePaths,
): string[] {
  return findMachinePaths(text, paths).map(
    ({ line, what }) => `${file}:${line} holds ${what}`,
  );
}
