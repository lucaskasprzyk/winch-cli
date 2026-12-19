import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export class GitError extends Error {
  override name = "GitError";
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
}

// What git needs to find its configuration, credentials helpers, SSH agent and proxy. A
// tracker token or a provider key is not on the list: commands that the clone's configuration
// names (an upload-pack, an SSH command, a credential helper) run with this environment, and
// an agent can have written that configuration in an earlier step.
const GIT_PASSED = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "SSH_AUTH_SOCK",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SystemRoot",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PATHEXT",
  "ComSpec",
];
const GIT_PASSED_PREFIXES = ["GIT_", "LC_"];
const SECRET_LIKE = /TOKEN|SECRET|PASSWORD|API_KEY/i;

// Hooks and the fsmonitor are programs the clone names; winch runs none of them. Replace refs,
// a graft file and a commit-graph file change which object or which parents a name gives,
// while the name winch records stays the same; winch reads the objects as they are.
export const GIT_SAFETY = [
  "--no-replace-objects",
  "-c",
  `core.hooksPath=${devNull}`,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.commitGraph=false",
  "-c",
  "advice.graftFileDeprecated=false",
];

/** The environment winch's own git calls get: the allowed variables, never a secret. */
export function gitEnv(env: Env = process.env): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const allowed =
      GIT_PASSED.includes(name) ||
      (GIT_PASSED_PREFIXES.some((prefix) => name.startsWith(prefix)) &&
        !SECRET_LIKE.test(name));
    if (allowed) result[name] = value;
  }
  // A remote that asks for credentials must fail, not wait for a person.
  result.GIT_TERMINAL_PROMPT = "0";
  result.GIT_GRAFT_FILE = devNull;
  return result;
}

/** Runs git without the clone's hooks; throws only when git itself cannot be started. */
export function runGit(
  cwd: string,
  args: string[],
  env?: Env,
  input?: string | Buffer,
): GitResult {
  const result = execGit(cwd, args, env, input);
  const stdout = result.stdout.toString("utf8");
  return {
    ...result,
    stdout: result.ok ? stdout.replace(/\n$/, "") : stdout,
  };
}

/**
 * Whether winch's git calls take an answer that cannot change from memory (#140). A run reads the
 * same objects again on every turn of its loop, and each read is a process of its own.
 */
let remembering = true;

/** The answers kept, oldest first, and their size in bytes, keys included. */
const remembered = new Map<string, Buffer>();
let rememberedBytes = 0;
const REMEMBERED_LIMIT = 32 * 1024 * 1024;
const ANSWER_LIMIT = 1024 * 1024;

/** Turns the memory of fixed answers on or off, and empties it either way. */
export function rememberFixedAnswers(on: boolean): void {
  remembering = on;
  remembered.clear();
  rememberedBytes = 0;
}

// SHA-1 ids only: in a SHA-1 repository 64 hex digits are a ref name. A SHA-256 repository's full
// ids are not kept; a ref there named with 40 hex digits would be, and winch passes these calls only
// ids from git's own output, never a name.
const FULL_ID = /^[0-9a-f]{40}$/;
const LS_TREE_OPTIONS = new Set(["-z", "-r", "--full-tree"]);

/**
 * Whether the answer of git to `args` is fixed by the arguments alone, so a successful one can be
 * given again. The calls, one by one: `cat-file blob <full id>`, `ls-tree -z [-r] [--full-tree]
 * <full id>[^{tree}] [--] [path...]` and `check-ref-format <ref>`. An object's content is fixed by
 * its full id, since GIT_SAFETY keeps replace refs, grafts and the commit-graph out, and a ref
 * name's form by its spelling. Not on the list: what reads history (`merge-base`, `rev-list`,
 * `log`), whose answer moves with the boundary of a shallow clone; `check-ref-format --branch`,
 * which resolves `@{-1}`; and every call with input, `hash-object --stdin` among them.
 */
function fixedAnswer(args: readonly string[]): boolean {
  const [command, ...rest] = args;
  if (command === "cat-file") {
    return (
      rest.length === 2 && rest[0] === "blob" && FULL_ID.test(rest[1] ?? "")
    );
  }
  if (command === "check-ref-format") {
    return rest.length === 1 && !(rest[0] ?? "-").startsWith("-");
  }
  if (command !== "ls-tree") return false;
  let at = 0;
  while (LS_TREE_OPTIONS.has(rest[at] ?? "")) at += 1;
  // Without -z git quotes names as its configuration says.
  if (!rest.slice(0, at).includes("-z")) return false;
  const object = rest[at] ?? "";
  if (!FULL_ID.test(object.replace(/\^\{tree\}$/, ""))) return false;
  const paths = rest.slice(at + 1);
  if (paths[0] === "--") return true;
  return paths.every((path) => !path.startsWith("-"));
}

function execGit(
  cwd: string,
  args: string[],
  env?: Env,
  input?: string | Buffer,
): Omit<GitResult, "stdout"> & { stdout: Buffer } {
  const passed = gitEnv(env);
  const key =
    remembering && input === undefined && fixedAnswer(args)
      ? JSON.stringify([
          cwd,
          args,
          Object.entries(passed)
            .filter(([name]) => name.startsWith("GIT_"))
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        ])
      : null;
  const known = key === null ? undefined : remembered.get(key);
  if (known !== undefined) {
    return { ok: true, stdout: Buffer.from(known), stderr: "", status: 0 };
  }
  try {
    const stdout = execFileSync("git", [...GIT_SAFETY, ...args], {
      cwd,
      env: passed,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      ...(input === undefined ? {} : { input }),
      maxBuffer: 64 * 1024 * 1024,
    });
    if (key !== null) remember(key, stdout);
    return { ok: true, stdout, stderr: "", status: 0 };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & {
      stdout?: Buffer;
      stderr?: Buffer;
      status?: number | null;
    };
    // Node reports a missing working directory the same way as a missing git.
    if (failure.code === "ENOENT") {
      throw new GitError(
        isDirectory(cwd) ? "git is not on PATH" : `${cwd} is not a directory`,
      );
    }
    return {
      ok: false,
      stdout: failure.stdout ?? Buffer.alloc(0),
      stderr: failure.stderr?.toString("utf8") ?? "",
      status: failure.status ?? null,
    };
  }
}

/** Keeps a successful answer, dropping the oldest ones to stay within the limit. */
function remember(key: string, answer: Buffer): void {
  if (answer.length > ANSWER_LIMIT) return;
  const size = answer.length + Buffer.byteLength(key);
  for (const [oldKey, old] of remembered) {
    if (rememberedBytes + size <= REMEMBERED_LIMIT) break;
    remembered.delete(oldKey);
    rememberedBytes -= old.length + Buffer.byteLength(oldKey);
  }
  remembered.set(key, Buffer.from(answer));
  rememberedBytes += size;
}

/**
 * The output of git as the bytes it wrote, for names and contents that need not be UTF-8, or an
 * error that starts with `context` and ends with git's reason.
 */
export function gitBytes(
  cwd: string,
  args: string[],
  context: string,
  env?: Env,
  input?: string | Buffer,
): Buffer {
  const result = execGit(cwd, args, env, input);
  if (result.ok) return result.stdout;
  throw new GitError(`${context}: ${reason({ ...result, stdout: "" })}`);
}

/** What stands at a path in a commit's tree. */
export type TreeEntry =
  | { kind: "file"; content: Buffer }
  | { kind: "absent" }
  | {
      kind: "other";
      what: string;
      /** Where a symbolic link at the path itself points: what git stores for it. */
      target?: Buffer;
    };

/**
 * The file at `path` (`/`-separated, relative to the root) in the tree of `commit`, byte for
 * byte. The tree is walked one directory at a time by name, so no pathspec rule applies and
 * nothing is followed: a symbolic link, a directory or a submodule at the path or on the way
 * to it is reported as such, never resolved.
 */
export function fileAt(
  repoDir: string,
  commit: string,
  path: string,
  env?: Env,
): TreeEntry {
  const parts = path.split("/");
  let tree = `${commit}^{tree}`;
  for (const [index, part] of parts.entries()) {
    const shown = parts.slice(0, index + 1).join("/");
    const listing = execGit(repoDir, ["ls-tree", "-z", tree], env);
    if (!listing.ok) {
      throw new GitError(
        `cannot list ${index === 0 ? "the root" : parts.slice(0, index).join("/")} of ${commit}: ${reason({ ...listing, stdout: "" })}`,
      );
    }
    // Compared as bytes: a name that is not valid UTF-8 must not match a path by its decoding.
    const wanted = Buffer.from(part, "utf8");
    const entry = treeEntries(listing.stdout).find((e) =>
      e.name.equals(wanted),
    );
    if (entry === undefined) return { kind: "absent" };
    const last = index === parts.length - 1;
    const regular = entry.mode === "100644" || entry.mode === "100755";
    if (entry.mode === "040000" && !last) {
      tree = entry.object;
      continue;
    }
    // A file where a directory would be: no path below it can exist.
    if (regular && !last) return { kind: "absent" };
    const read = (): Buffer => {
      const blob = execGit(repoDir, ["cat-file", "blob", entry.object], env);
      if (blob.ok) return blob.stdout;
      throw new GitError(
        `cannot read ${path} of ${commit}: ${reason({ ...blob, stdout: "" })}`,
      );
    };
    if (regular) return { kind: "file", content: read() };
    const link = entry.mode === "120000";
    const what = link
      ? "a symbolic link"
      : entry.mode === "040000"
        ? "a directory"
        : entry.mode === "160000"
          ? "a submodule"
          : `an entry of mode ${entry.mode}`;
    return {
      kind: "other",
      what: `${shown} is ${what}`,
      ...(link && last ? { target: read() } : {}),
    };
  }
  return { kind: "absent" };
}

/**
 * The entries of `git ls-tree -z` output, `<mode> <type> <object>\t<name>\0` each, with the
 * name as the bytes git stores.
 */
function treeEntries(
  listing: Buffer,
): { mode: string; object: string; name: Buffer }[] {
  const entries: { mode: string; object: string; name: Buffer }[] = [];
  let start = 0;
  while (start < listing.length) {
    const end = listing.indexOf(0, start);
    const record = listing.subarray(start, end === -1 ? listing.length : end);
    start = end === -1 ? listing.length : end + 1;
    const tab = record.indexOf(0x09);
    const match =
      tab === -1
        ? null
        : /^(\d{6}) \w+ ([0-9a-f]+)$/.exec(
            record.subarray(0, tab).toString("latin1"),
          );
    if (match === null) {
      throw new GitError(
        `git ls-tree printed an entry it should not: ${JSON.stringify(record.toString("utf8"))}`,
      );
    }
    entries.push({
      mode: match[1] ?? "",
      object: match[2] ?? "",
      name: record.subarray(tab + 1),
    });
  }
  return entries;
}

/**
 * Null when git fails without a word on stderr, which is how `--quiet` reports a missing
 * ref or object; any other failure is an error that keeps git's own reason.
 */
export function gitQuiet(
  cwd: string,
  args: string[],
  env?: Env,
): string | null {
  const result = runGit(cwd, args, env);
  if (result.ok) return result.stdout;
  if (result.stderr.trim() === "") return null;
  throw new GitError(`git ${args[0]} failed in ${cwd}: ${reason(result)}`);
}

/** The output of git, or an error that starts with `context` and ends with git's reason. */
export function gitOrFail(
  cwd: string,
  args: string[],
  context: string,
  env?: Env,
  input?: string | Buffer,
): string {
  const result = runGit(cwd, args, env, input);
  if (result.ok) return result.stdout;
  throw new GitError(`${context}: ${reason(result)}`);
}

/**
 * The top directory of the working tree that holds `dir`. It must be the directory whose
 * `.git` git opened: `core.worktree` or `GIT_WORK_TREE` can name another directory, and winch
 * would then write its files and start the agent there. A linked worktree (`git worktree add`)
 * has a `.git` file that names its git directory, and is accepted. The git directory must also be
 * its own common directory, or a linked worktree's `<common>/worktrees/<name>`: a `commondir` file
 * that names another repository's git directory would make git take that repository's refs,
 * objects and configuration, its origin included.
 */
export function repositoryRoot(dir: string, env?: Env): string {
  if (!isDirectory(dir)) throw new GitError(`${dir} is not a directory`);
  const result = runGit(
    dir,
    ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
    env,
  );
  if (!result.ok) {
    if (/not a git repository/i.test(result.stderr)) {
      throw new GitError(`${dir} is not inside a git repository`);
    }
    throw new GitError(
      `git cannot open the repository in ${dir}: ${reason(result)}`,
    );
  }
  // A git that does not know an option prints it as a line of its own and exits 0, and a path
  // with a line break in it adds lines: either way the answer is not the three paths asked for.
  const lines = result.stdout.split("\n");
  const [root = "", gitDir = "", common = ""] = lines;
  if (
    lines.length !== 3 ||
    !isAbsolute(root) ||
    !isAbsolute(gitDir) ||
    common === "" ||
    common.startsWith("-")
  ) {
    throw new GitError(
      `git rev-parse in ${dir} did not answer with the working tree, the git directory and the common directory: ${JSON.stringify(result.stdout)}`,
    );
  }
  // Without --path-format=absolute, which needs git 2.31, the common directory comes relative
  // to the directory git ran in, which git sees with its links resolved.
  const commonDir = resolve(realpathSync(dir), common);
  if (!ownsGitDir(root, gitDir)) {
    throw new GitError(
      `the working tree of the repository in ${dir} is ${root}, not the directory that holds its .git (${gitDir}); winch does not run where core.worktree or GIT_WORK_TREE moves the working tree`,
    );
  }
  if (!ownCommonDir(gitDir, commonDir)) {
    throw new GitError(
      `the git directory ${gitDir} of the repository in ${dir} takes its refs, objects and configuration from ${commonDir}, which is neither itself nor the repository of a linked worktree; winch does not run where a commondir file points elsewhere`,
    );
  }
  return root;
}

/** Whether `commonDir` is `gitDir` itself, or the repository whose linked worktree it is. */
function ownCommonDir(gitDir: string, commonDir: string): boolean {
  try {
    const git = realpathSync(gitDir);
    const common = realpathSync(commonDir);
    return git === common || dirname(git) === join(common, "worktrees");
  } catch {
    return false;
  }
}

/** Whether `root/.git` is `gitDir`, or a file whose `gitdir:` line names it. */
function ownsGitDir(root: string, gitDir: string): boolean {
  const entry = join(root, ".git");
  try {
    const target = statSync(entry).isDirectory()
      ? entry
      : /^gitdir: (.+)$/m.exec(readFileSync(entry, "utf8"))?.[1];
    if (target === undefined) return false;
    const path = isAbsolute(target) ? target : resolve(root, target);
    return realpathSync(path) === realpathSync(gitDir);
  } catch {
    return false;
  }
}

function reason(result: GitResult): string {
  const lines = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("hint:"));
  return lines.length > 0
    ? lines.join(" ")
    : `git exited with ${result.status}`;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
