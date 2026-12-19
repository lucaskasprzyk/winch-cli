#!/usr/bin/env node
// The one command a leading session may run to approve an item's pull request (#99):
//
//   review-approve.ts <pr> <sha> <body-file> <sha256 of the body file>
//
// It runs from a copy the owner installs outside every working clone (docs/setup.md, "The approve script"), and the
// host's permission rule names that copy alone. It starts review.yml on main with verdict approve and
// approve-owner-reserved false, and only after it has refused what review.yml would refuse: it runs the same guard,
// so a pull request that changes an owner-reserved path or the package version stays with the owner. The arguments
// cannot name the repository, the ref, the verdict or the owner input. It imports only `node:` modules and the
// guard beside it, so the copy needs nothing installed. It lives under `.github/workflows/`, so it is itself an
// owner-reserved path. Tests: test/review-approve.test.ts.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Fetch,
  GitHub,
  type GuardEnv,
  guard,
  type Log,
  OWNER_INPUT,
  quote,
} from "./review-guard.ts";

export const REPOSITORY = "lucaskasprzyk/winch-cli";
export const WORKFLOW = "review.yml";
export const REF = "main";

/** Where the owner installs the copy; the host rule names the script by this path. */
export const INSTALL_DIR = "/usr/local/libexec/winch-approve";

/** The files of the copy, each equal to its source on main. */
export const COPIED = ["review-approve.ts", "review-guard.ts"] as const;

/** GitHub's limit for the inputs of a workflow_dispatch: "The maximum payload for `inputs` is 65,535 characters". */
export const INPUTS_LIMIT = 65_535;

const API = "https://api.github.com";
const USAGE =
  "usage: review-approve.ts <pr> <sha> <body-file> <sha256 of the body file>";

/**
 * The settings at the start of the install script: who must own every directory on the way, the group of the copy (root's own
 * group, `id -gn root`: `wheel` on macOS and the BSDs, `root` on Linux), the parents checked
 * before anything is written, and the directory that holds the copy's directory. Tests put a temporary tree and
 * their own user here; nothing else of the script changes.
 */
export const INSTALL_SETTINGS = `u=root; g=$(id -gn "$u"); p="/ /usr /usr/local"; l=${dirname(INSTALL_DIR)};`;

/**
 * The script the root shell runs, in order: the caller's `TMPDIR` is dropped, since a `sudo` that keeps it would make a
 * `mktemp` that honours `TMPDIR` (GNU) put the temporary directory in the user's own folder, where the user can swap
 * the files before they are installed (macOS `mktemp` takes root's own temporary folder ahead of `TMPDIR`); the parents
 * are checked before anything is written, with `find`'s own failure kept (a path it cannot read refuses, a link
 * refuses: `find` does not follow it); the archive is extracted to a temporary directory removed on every exit and must
 * hold both files; the directory for the copy is made only then and checked the same way; an existing copy directory
 * must be a real directory holding nothing but the two files; the two files are installed by name.
 */
export const INSTALL_SCRIPT = [
  `set -eu; unset TMPDIR; ${INSTALL_SETTINGS} d=$l/${INSTALL_DIR.split("/").at(-1)}; w=.github/workflows;`,
  String.raw`chk() { bad=$(find "$@" -maxdepth 0 \( ! -type d -o ! -user "$u" -o -perm -g+w -o -perm -o+w \) -print); test -z "$bad" || { echo "refused: not a directory only $u can write: $bad" >&2; exit 1; }; };`,
  "chk $p;",
  String.raw`t=$(mktemp -d); trap "rm -rf \"\$t\"" EXIT; tar -x -C "$t";`,
  `for n in ${COPIED.join(" ")}; do test -f "$t/$w/$n" || { echo "refused: the archive holds no $w/$n" >&2; exit 1; }; done;`,
  'test -d "$l" || install -d -o "$u" -g "$g" -m 0755 "$l"; chk "$l";',
  String.raw`if [ -e "$d" ] || [ -L "$d" ]; then chk "$d"; bad=$(find "$d" -mindepth 1 \( ! -type f -o \( ${COPIED.map((name) => `! -name ${name}`).join(" ")} \) \) -print); test -z "$bad" || { echo "refused: $d holds more than the two files: $bad" >&2; exit 1; }; else install -d -o "$u" -g "$g" -m 0755 "$d"; fi;`,
  `for n in ${COPIED.join(" ")}; do install -o "$u" -g "$g" -m 0555 "$t/$w/$n" "$d/$n"; done;`,
  `chk "$d"; ls -ld "$d" ${COPIED.map((name) => `"$d/${name}"`).join(" ")}; shasum -a 256 ${COPIED.map((name) => `"$d/${name}"`).join(" ")}`,
].join(" ");

/** The one command the owner runs to install the copy, from a clone of the repository. */
export const INSTALL_COMMAND = `git -C <clone> fetch origin && git -C <clone> archive origin/main ${COPIED.map((name) => `.github/workflows/${name}`).join(" ")} | sudo sh -c '${INSTALL_SCRIPT}'`;

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

interface Body {
  text: string;
  inputs: Record<string, string>;
}

function usage(args: readonly string[]): string | null {
  if (args.length !== 4) {
    return `takes exactly 4 arguments, got ${args.length}`;
  }
  const flag = args.find((arg) => arg.startsWith("-"));
  if (flag !== undefined) {
    return `takes no options, got ${quote(flag)}`;
  }
  const [pr = "", sha = "", , sum = ""] = args;
  if (!/^[1-9][0-9]*$/.test(pr)) {
    return `pr must be a positive integer, got ${quote(pr)}`;
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return `sha must be a full 40-character lowercase commit SHA, got ${quote(sha)}`;
  }
  if (!/^[0-9a-f]{64}$/.test(sum)) {
    return `the sum must be 64 lowercase hex digits of sha256, got ${quote(sum)}`;
  }
  return null;
}

/**
 * The body file, read once: the bytes whose sum is checked are the bytes that are sent. A link is not followed, so
 * the file the caller hashed is the file that is read.
 */
function readBody(
  path: string,
  sum: string,
  pr: string,
  sha: string,
): Body | string {
  let bytes: Buffer;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile())
        return `${quote(path)} is not a regular file`;
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return `cannot read ${quote(path)} as a regular file that is not a link: ${quote((error as Error).message)}`;
  }
  const actual = sha256(bytes);
  if (actual !== sum) {
    return `the sha256 of ${quote(path)} is ${actual}, not ${sum}; nothing is read from GitHub`;
  }
  if (bytes.length === 0) return `${quote(path)} is empty`;
  let text: string;
  try {
    // ignoreBOM keeps a leading byte order mark in the text, so what is sent is every byte that was hashed.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return `${quote(path)} is not UTF-8`;
  }
  if (text === "") return `${quote(path)} is empty`;
  const inputs = {
    pr,
    sha,
    verdict: "approve",
    body: text,
    [OWNER_INPUT]: "false",
  };
  const size = JSON.stringify(inputs).length;
  if (size > INPUTS_LIMIT) {
    return `the inputs with this body are ${size} characters, and GitHub takes at most ${INPUTS_LIMIT}`;
  }
  return { text, inputs };
}

/** Why the copy in `dir` is not the files on main, or null when every file is equal byte for byte. */
async function copyProblem(
  github: GitHub,
  dir: string,
): Promise<string | null> {
  for (const name of COPIED) {
    const path = `.github/workflows/${name}`;
    const url = `${API}/repos/${REPOSITORY}/contents/${path}?ref=${REF}`;
    const answer = await github.send(
      "GET",
      url,
      undefined,
      "application/vnd.github.raw+json",
    );
    if (answer.status !== 200) {
      return `GitHub answered ${answer.status} to GET ${url}, so the copy of ${name} cannot be compared with main`;
    }
    const main = Buffer.from(answer.text, "utf8");
    let own: Buffer;
    try {
      own = readFileSync(join(dir, name));
    } catch (error) {
      return `cannot read the copy ${quote(join(dir, name))}: ${quote((error as Error).message)}`;
    }
    if (!own.equals(main)) {
      return `the copy ${quote(join(dir, name))} (sha256 ${sha256(own)}) is not ${path} on ${REF} (sha256 ${sha256(main)})`;
    }
  }
  return null;
}

const RESERVED = "changes owner-reserved paths or the package version";

/**
 * The guard's log for the caller of this script. A refusal for owner-reserved paths or the version says whose
 * approval it is; the line that tells a workflow run to set the owner input is replaced, since this script never
 * sets it and its caller must not.
 */
function forCaller(log: Log, pr: string): Log {
  return (line) => {
    if (!line.includes(RESERVED)) {
      log(line);
      return;
    }
    log(
      line.includes(OWNER_INPUT)
        ? `::error::approve refused for pull request #${pr}: it ${RESERVED}`
        : line,
    );
    log(
      `pull request #${pr} stays with the owner: the owner approves it with the command file and merges it; this script never approves it`,
    );
  };
}

/**
 * Checks the arguments, the body's sum, the copy and the guard, then starts review.yml. Returns the exit code: 0 when
 * the workflow was started, 1 when anything refused, 2 for wrong arguments.
 */
export async function main(
  args: readonly string[],
  fetch: Fetch,
  token: () => Promise<string>,
  log: Log,
  dir: string,
): Promise<number> {
  const wrong = usage(args);
  if (wrong !== null) {
    log(`::error::${wrong}`);
    log(USAGE);
    return 2;
  }
  const [pr = "", sha = "", path = "", sum = ""] = args;
  const body = readBody(path, sum, pr, sha);
  if (typeof body === "string") {
    log(`::error::${body}`);
    return 1;
  }
  let secret: string;
  try {
    secret = (await token()).trim();
  } catch (error) {
    log(
      `::error::cannot get a token from gh auth token: ${quote((error as Error).message)}`,
    );
    return 1;
  }
  if (secret === "") {
    log("::error::gh auth token gave an empty token");
    return 1;
  }
  const github = new GitHub(fetch, secret);
  let copy: string | null;
  try {
    copy = await copyProblem(github, dir);
  } catch (error) {
    copy = (error as Error).message;
  }
  if (copy !== null) {
    log(`::error::${copy}; the owner installs the copy again:`);
    log(INSTALL_COMMAND);
    return 1;
  }
  log(`the copy in ${quote(dir)} is ${COPIED.join(" and ")} on ${REF}`);
  const env: GuardEnv = {
    token: secret,
    checksToken: secret,
    repo: REPOSITORY,
    owner: REPOSITORY.split("/")[0] ?? "",
    actor: "",
    triggeringActor: "",
    pr,
    sha,
    verdict: "approve",
    body: body.text,
    approveOwnerReserved: "false",
  };
  const plan = await guard(env, fetch, forCaller(log, pr));
  if (plan === null) {
    log(`nothing started: review.yml would refuse this approve`);
    return 1;
  }
  if (plan.event !== "APPROVE" || plan.body !== body.text) {
    log("::error::the guard planned something other than this approve");
    return 1;
  }
  const url = `${API}/repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/dispatches`;
  let answer: Awaited<ReturnType<GitHub["send"]>>;
  try {
    answer = await github.send("POST", url, {
      ref: REF,
      inputs: body.inputs,
    });
  } catch (error) {
    log(
      `::error::starting ${WORKFLOW} failed: ${(error as Error).message}; whether a run started is unknown`,
    );
    return 1;
  }
  if (answer.status !== 200 && answer.status !== 204) {
    log(
      `::error::GitHub answered ${answer.status} to POST ${url}: ${quote(answer.text.slice(0, 300))}`,
    );
    return 1;
  }
  let run = "GitHub named no run";
  try {
    const link = (JSON.parse(answer.text) as { html_url?: unknown }).html_url;
    if (typeof link === "string") run = link;
  } catch {
    // A 204 has no body; the run is then found in the workflow's list.
  }
  log(
    `started ${WORKFLOW} on ${REF}: approve ${sha} of pull request #${pr}, body sha256 ${sum}; ${run}`,
  );
  return 0;
}

function ghToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "gh",
      ["auth", "token", "--hostname", "github.com"],
      { encoding: "utf8", timeout: 30_000 },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
  });
}

// As in review-guard.ts: the real paths are compared, so a start through a link still runs.
function startedAsScript(): boolean {
  const started = process.argv[1];
  if (started === undefined) return false;
  try {
    return (
      realpathSync(started) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (startedAsScript()) {
  process.exitCode = await main(
    process.argv.slice(2),
    (url, init) => globalThis.fetch(url, init),
    ghToken,
    (line) => process.stdout.write(`${line}\n`),
    dirname(realpathSync(fileURLToPath(import.meta.url))),
  );
}
