// The decision of review.yml: which files of a pull request are owner-reserved, whose pull request it is,
// whether a verdict may be submitted (an approval only on a head that is not behind the default branch and
// whose required checks are all success), what the review body lists, and the dismissal of an approval whose
// pull request head moved while it was submitted.
//
// review.yml runs it from its own checkout of main with the runner's preinstalled Node, which strips the
// types: `node .github/workflows/review-guard.ts guard`, then `... submit`. It imports only `node:` modules,
// so the job that holds the reviewer token installs nothing. It lives under `.github/workflows/`, so it is
// itself an owner-reserved path. Tests: test/review-guard.test.ts.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The owner-reserved paths, the one list of them, less the names inside the item folders (ITEM_FOLDERS); the name
 * `.winch/items` itself stays reserved. A directory ends with "/"; it also matches a file or a link with the
 * directory's own name. CODEOWNERS is reserved in every place GitHub reads it from.
 */
export const OWNER_RESERVED: readonly string[] = [
  ".github/workflows/",
  ".claude/",
  ".codex/",
  ".winch/",
  "templates/",
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
];

/**
 * The one place inside a reserved path that is not reserved: the item folders, `.winch/items/<ref>-<slug>/`,
 * which every pull request of a winch run changes. The rest of `.winch/` (the setup, the program) stays reserved.
 */
export const ITEM_FOLDERS = ".winch/items/";

/** The file whose `version` release.yml publishes. */
export const PACKAGE_FILE = "package.json";

/** The input that lets the owner's own pull request with a match be approved. */
export const OWNER_INPUT = "approve-owner-reserved";

/** The compare API lists at most this many files; a list this long may be cut short. */
export const COMPARE_FILE_LIMIT = 300;

const API = "https://api.github.com";
const ACTIVITY_PAGES = 10;
const SHA = /^[0-9a-f]{40}$/;

export type Fetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: "manual";
  },
) => Promise<Response>;

export type Log = (line: string) => void;

export interface GuardEnv {
  token: string;
  /** The job's own token, which reads the check runs and commit statuses; the reviewer app is not given them. */
  checksToken: string;
  repo: string;
  owner: string;
  actor: string;
  triggeringActor: string;
  pr: string;
  sha: string;
  verdict: string;
  body: string;
  approveOwnerReserved: string;
}

export interface Plan {
  event: "APPROVE" | "REQUEST_CHANGES";
  body: string;
}

export interface ChangedFile {
  filename: string;
  previous_filename?: string;
  status: string;
}

export interface Match {
  /** One line, printable ASCII only, starting with a double quote. */
  line: string;
}

/** A read the guard needed and could not make; it refuses an approval. */
export class ReadError extends Error {}

/**
 * The name as one line of printable ASCII in double quotes: quotes and backslashes escaped, every other
 * character outside 0x20-0x7e as \u{hex}, so a newline, a control character or a direction override cannot
 * break or disguise a log line or a line of the review body.
 */
export function quote(text: string): string {
  let out = '"';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '"' || char === "\\") out += `\\${char}`;
    else if (code >= 0x20 && code <= 0x7e) out += char;
    else out += `\\u{${code.toString(16)}}`;
  }
  return `${out}"`;
}

// The owner's machine has a case-insensitive file system that folds Unicode case, so `.Claude/x` and
// `.claude/x` are one file there; compatibility forms (a long s, a Kelvin sign) are folded too. Folding
// more than the file system does only makes the guard refuse more.
function fold(path: string): string {
  return path.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");
}

// Compared as written, not folded: folding would widen the exception, since `.winch/itemſ/` folds to its name and
// is another directory on the owner's file system; a name of another case is refused, which is only stricter.
// A name is inside an item folder only with at least two segments after ITEM_FOLDERS (`<ref>-<slug>/<file>`), so
// a name directly under `.winch/items/`, a file or a link in place of a whole item folder included, stays reserved.
// A segment that is empty, `.` or `..` is refused, so the name cannot climb out of the item folders.
function inItemFolders(path: string): boolean {
  if (!path.startsWith(ITEM_FOLDERS)) return false;
  const segments = path.slice(ITEM_FOLDERS.length).split("/");
  if (segments.length < 2) return false;
  return segments.every(
    (segment) => segment !== "" && segment !== "." && segment !== "..",
  );
}

export function isOwnerReserved(path: string): boolean {
  if (inItemFolders(path)) return false;
  const folded = fold(path);
  return OWNER_RESERVED.some((entry) => {
    const name = fold(entry.endsWith("/") ? entry.slice(0, -1) : entry);
    return folded === name || folded.startsWith(`${name}/`);
  });
}

/** Every changed file whose name before or after the change is owner-reserved. */
export function reservedMatches(files: readonly ChangedFile[]): Match[] {
  const matches: Match[] = [];
  for (const file of files) {
    const previous = file.previous_filename;
    if (
      isOwnerReserved(file.filename) ||
      (previous !== undefined && isOwnerReserved(previous))
    ) {
      const from =
        previous !== undefined && previous !== file.filename
          ? `, from ${quote(previous)}`
          : "";
      matches.push({
        line: `${quote(file.filename)} (${quote(file.status).slice(1, -1)}${from})`,
      });
    }
  }
  return matches;
}

export function touchesPackageFile(files: readonly ChangedFile[]): boolean {
  return files.some(
    (file) =>
      file.filename === PACKAGE_FILE || file.previous_filename === PACKAGE_FILE,
  );
}

/**
 * The `version` of package.json as JSON text, or "absent" when the file does not exist at that commit.
 * A file that does not parse, or is not a JSON object, cannot be read.
 */
export function packageVersion(text: string | null, where: string): string {
  if (text === null) return "absent";
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ReadError(`${PACKAGE_FILE} at ${where} does not parse as JSON`);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new ReadError(`${PACKAGE_FILE} at ${where} is not a JSON object`);
  }
  const version = (data as Record<string, unknown>).version;
  return version === undefined ? "no version" : JSON.stringify(version);
}

export function versionMatch(before: string, after: string): Match | null {
  if (before === after) return null;
  return {
    line: `${quote(PACKAGE_FILE)} (version ${shown(before)} -> ${shown(after)})`,
  };
}

function shown(version: string): string {
  if (version === "absent" || version === "no version") return version;
  const value: unknown = JSON.parse(version);
  return typeof value === "string" ? quote(value) : `JSON ${quote(version)}`;
}

/**
 * The review body of an approval the owner allowed: every matched file first, then the given body, so
 * nothing in the given body (an open HTML comment, an open <details>) can hide the list.
 */
export function bodyWithMatches(
  body: string,
  matches: readonly Match[],
): string {
  // Every listed line starts with a double quote, so none of them can close the fence, and inside it
  // no file name becomes markup, a link or a mention.
  return [
    `Approved with \`${OWNER_INPUT}\`. Owner-reserved paths and package version changes in this pull request (${matches.length}), each name in double quotes with escapes:`,
    "",
    "```text",
    ...matches.map((match) => match.line),
    "```",
    "",
    body,
  ].join("\n");
}

interface Answer {
  status: number;
  text: string;
  link: string | null;
}

/** The client of the guard and of review-approve.ts: it sends the token to GitHub's API and nowhere else. */
export class GitHub {
  readonly #fetch: Fetch;
  readonly #token: string;

  constructor(fetch: Fetch, token: string) {
    this.#fetch = fetch;
    this.#token = token;
  }

  async send(
    method: string,
    url: string,
    body?: unknown,
    accept = "application/vnd.github+json",
  ): Promise<Answer> {
    if (!url.startsWith(`${API}/`)) {
      throw new ReadError(`refused to send the token to ${quote(url)}`);
    }
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers: {
          accept,
          authorization: `Bearer ${this.#token}`,
          "content-type": "application/json",
          "user-agent": "winch-review-guard",
          "x-github-api-version": "2022-11-28",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
      });
    } catch (error) {
      throw new ReadError(
        `${method} ${url} did not reach GitHub: ${quote((error as Error).message)}`,
      );
    }
    return {
      status: response.status,
      text: await response.text(),
      link: response.headers.get("link"),
    };
  }

  async json(method: string, path: string, body?: unknown): Promise<unknown> {
    const answer = await this.send(method, `${API}${path}`, body);
    return okJson(method, `${API}${path}`, answer);
  }
}

function okJson(method: string, url: string, answer: Answer): unknown {
  if (answer.status < 200 || answer.status >= 300) {
    throw new ReadError(
      `GitHub answered ${answer.status} to ${method} ${url}: ${quote(answer.text.slice(0, 300))}`,
    );
  }
  try {
    return JSON.parse(answer.text);
  } catch {
    throw new ReadError(`GitHub's answer to ${method} ${url} is not JSON`);
  }
}

function field(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new ReadError(`GitHub's answer has no ${what}`);
  }
  return value;
}

interface Pull {
  state: string;
  head: string;
  headRef: string;
  headRepo: string | null;
  baseRef: string;
  baseRepo: string;
  author: string;
  authorType: string;
}

async function readPull(github: GitHub, env: GuardEnv): Promise<Pull> {
  const data = await github.json("GET", `/repos/${env.repo}/pulls/${env.pr}`);
  const headRepo = field(data, "head", "repo", "full_name");
  return {
    state: text(field(data, "state"), "state"),
    head: text(field(data, "head", "sha"), "head sha"),
    headRef: text(field(data, "head", "ref"), "head ref"),
    headRepo: typeof headRepo === "string" ? headRepo : null,
    baseRef: text(field(data, "base", "ref"), "base ref"),
    baseRepo: text(field(data, "base", "repo", "full_name"), "base repository"),
    author: text(field(data, "user", "login"), "author"),
    authorType: text(field(data, "user", "type"), "author type"),
  };
}

/**
 * The URL of the next page a Link header names, or null when it names none. The header must be what GitHub
 * sends (measured on /activity): values `<URL>; rel="word"` separated by ", ". Anything else is a read that
 * failed, never "no next page": a page skipped would hide a push, as the list comes newest first.
 */
export function nextLink(link: string | null): string | null {
  if (link === null) return null;
  let next: string | null = null;
  // A URL inside angle brackets holds no blank, so ", " only ever separates values.
  for (const value of link.split(", ")) {
    const found = /^<([^<>\s]+)>; rel="([a-z]+)"$/.exec(value);
    if (found === null) {
      throw new ReadError(
        `the Link header is not a list of <URL>; rel="word" values: ${quote(link.slice(0, 300))}`,
      );
    }
    if (found[2] !== "next") continue;
    if (next !== null) {
      throw new ReadError(
        `the Link header names two next pages: ${quote(link.slice(0, 300))}`,
      );
    }
    next = found[1] ?? null;
  }
  return next;
}

/**
 * Why the pull request is not the owner's own, or an empty list when it is. Commit authors and committers
 * are text the pusher chooses, so the pushers come from the repository's activity list of the head branch.
 */
async function notOwnReasons(
  github: GitHub,
  env: GuardEnv,
  pull: Pull,
): Promise<string[]> {
  const reasons: string[] = [];
  if (pull.author !== env.owner) {
    reasons.push(
      `its author ${quote(pull.author)} is not the repository owner ${quote(env.owner)}`,
    );
  } else if (pull.authorType !== "User") {
    reasons.push(
      `its author ${quote(pull.author)} is of type ${quote(pull.authorType)}, not the user who owns the repository`,
    );
  }
  if (pull.headRepo !== env.repo) {
    reasons.push(
      `its head branch lives in ${pull.headRepo === null ? "a deleted repository" : quote(pull.headRepo)}, whose pushes this repository's activity list does not show`,
    );
  }
  // Either reason already refuses; reading the activity list then could only turn a clear refusal into
  // one that says the list could not be read.
  if (reasons.length > 0) return reasons;
  const ref = `refs/heads/${pull.headRef}`;
  const query = new URLSearchParams({ ref, per_page: "100" });
  let url: string | null = `${API}/repos/${env.repo}/activity?${query}`;
  let headSeen = false;
  const pushers = new Set<string>();
  for (let page = 0; url !== null; page++) {
    if (page === ACTIVITY_PAGES) {
      throw new ReadError(
        `the activity list of branch ${quote(pull.headRef)} has more than ${ACTIVITY_PAGES} pages`,
      );
    }
    const answer = await github.send("GET", url);
    const data = okJson("GET", url, answer);
    if (!Array.isArray(data)) {
      throw new ReadError(`the activity list of ${quote(ref)} is not a list`);
    }
    for (const activity of data) {
      if (field(activity, "ref") !== ref) continue;
      const actor = field(activity, "actor", "login");
      const name = typeof actor === "string" ? actor : "an unknown actor";
      if (name !== env.owner) pushers.add(name);
      if (field(activity, "after") === env.sha) headSeen = true;
    }
    url = nextLink(answer.link);
  }
  for (const pusher of pushers) {
    reasons.push(
      `its branch ${quote(pull.headRef)} received a push from ${quote(pusher)}`,
    );
  }
  if (!headSeen && reasons.length === 0) {
    throw new ReadError(
      `the activity list of branch ${quote(pull.headRef)} does not show who pushed ${env.sha}`,
    );
  }
  return reasons;
}

/** The mode of package.json in the commit's root tree, or null when the tree holds none. */
async function packageMode(
  github: GitHub,
  env: GuardEnv,
  sha: string,
): Promise<string | null> {
  const tree = await github.json("GET", `/repos/${env.repo}/git/trees/${sha}`);
  const entries = field(tree, "tree");
  if (!Array.isArray(entries)) {
    throw new ReadError(`the root tree of ${sha} lists no entries`);
  }
  const entry = entries.find((item) => field(item, "path") === PACKAGE_FILE);
  if (entry === undefined) {
    const truncated = field(tree, "truncated");
    if (truncated === true) {
      throw new ReadError(`the root tree of ${sha} is cut short`);
    }
    if (truncated !== false) {
      throw new ReadError(
        `the root tree of ${sha} does not say whether it is cut short`,
      );
    }
    return null;
  }
  return text(field(entry, "mode"), `mode of ${PACKAGE_FILE}`);
}

const REGULAR_FILE = ["100644", "100755"];

async function readPackage(
  github: GitHub,
  env: GuardEnv,
  sha: string,
): Promise<string | null> {
  const url = `${API}/repos/${env.repo}/contents/${PACKAGE_FILE}?ref=${sha}`;
  const answer = await github.send(
    "GET",
    url,
    undefined,
    "application/vnd.github.raw+json",
  );
  if (answer.status === 404) return null;
  if (answer.status < 200 || answer.status >= 300) {
    throw new ReadError(
      `GitHub answered ${answer.status} to GET ${url}: ${quote(answer.text.slice(0, 300))}`,
    );
  }
  return answer.text;
}

function validate(env: GuardEnv): string | null {
  if (!/^[1-9][0-9]*$/.test(env.pr)) {
    return `pr must be a positive integer, got ${quote(env.pr)}`;
  }
  if (!SHA.test(env.sha)) {
    return `sha must be a full 40-character lowercase commit SHA, got ${quote(env.sha)}`;
  }
  if (env.verdict !== "approve" && env.verdict !== "request-changes") {
    return `unknown verdict ${quote(env.verdict)}`;
  }
  if (!["true", "false", ""].includes(env.approveOwnerReserved)) {
    return `${OWNER_INPUT} must be true or false, got ${quote(env.approveOwnerReserved)}`;
  }
  if (env.verdict === "approve" && env.checksToken === "") {
    return "the token that reads the check runs and commit statuses is empty, so an approval cannot be checked";
  }
  return null;
}

/** A status check the default branch requires, and the app that must report it when the requirement names one. */
export interface RequiredCheck {
  context: string;
  app: number | null;
}

function requirement(
  context: unknown,
  app: unknown,
  where: string,
): RequiredCheck {
  const name = text(context, `name of a required check in ${where}`);
  if (app === undefined || app === null) return { context: name, app: null };
  if (typeof app !== "number" || !Number.isSafeInteger(app)) {
    throw new ReadError(
      `the required check ${quote(name)} in ${where} names an app that is not a number`,
    );
  }
  return { context: name, app };
}

export function checkLabel(check: RequiredCheck): string {
  return check.app === null
    ? quote(check.context)
    : `${quote(check.context)} of app ${check.app}`;
}

/**
 * The checks the default branch requires: those of its classic protection, from the branch answer already read,
 * and those of every active ruleset. Both can require checks at once (this repository: `check` and `guards`), so
 * reading only one would let the other's red check through.
 */
async function requiredChecks(
  github: GitHub,
  env: GuardEnv,
  branch: unknown,
  defaultBranch: string,
): Promise<RequiredCheck[]> {
  const found = new Map<string, RequiredCheck>();
  const add = (check: RequiredCheck) =>
    found.set(`${check.context}\u0000${check.app}`, check);
  const status = field(branch, "protection", "required_status_checks");
  if (status === undefined || status === null) {
    // Only a branch GitHub says is unprotected has no protection to read; a protected branch whose answer shows
    // no required checks is a read that did not show them, and the ruleset's checks would hide the gap.
    if (field(branch, "protected") !== false) {
      throw new ReadError(
        `the answer for branch ${quote(defaultBranch)} does not show the required checks of its protection`,
      );
    }
  } else {
    const checks = field(status, "checks");
    const contexts = field(status, "contexts");
    if (Array.isArray(checks)) {
      for (const check of checks) {
        add(
          requirement(
            field(check, "context"),
            field(check, "app_id"),
            "the branch protection",
          ),
        );
      }
      const missing = Array.isArray(contexts)
        ? contexts.filter(
            (context) =>
              !checks.some((check) => field(check, "context") === context),
          )
        : [];
      if (missing.length > 0) {
        throw new ReadError(
          `the branch protection requires ${missing.map((context) => quote(String(context))).join(", ")}, which its list of checks does not name`,
        );
      }
    } else if (Array.isArray(contexts)) {
      for (const context of contexts) {
        add(requirement(context, null, "the branch protection"));
      }
    } else {
      throw new ReadError(
        "the branch protection's required status checks list no checks",
      );
    }
  }
  const url = `${API}/repos/${env.repo}/rules/branches/${encodeURIComponent(defaultBranch)}?per_page=100`;
  const answer = await github.send("GET", url);
  const rules = okJson("GET", url, answer);
  if (nextLink(answer.link) !== null) {
    throw new ReadError(
      `the rules of branch ${quote(defaultBranch)} have more than one page`,
    );
  }
  if (!Array.isArray(rules)) {
    throw new ReadError(
      `the rules of branch ${quote(defaultBranch)} are not a list`,
    );
  }
  for (const rule of rules) {
    if (field(rule, "type") !== "required_status_checks") continue;
    const list = field(rule, "parameters", "required_status_checks");
    if (!Array.isArray(list)) {
      throw new ReadError(
        "a required_status_checks rule of a ruleset lists no checks",
      );
    }
    for (const item of list) {
      add(
        requirement(
          field(item, "context"),
          field(item, "integration_id"),
          "a ruleset",
        ),
      );
    }
  }
  if (found.size === 0) {
    throw new ReadError(
      `branch ${quote(defaultBranch)} requires no status check, so nothing shows that the head was checked`,
    );
  }
  return [...found.values()];
}

function runProblem(
  run: unknown,
  check: RequiredCheck,
  sha: string,
): string | null {
  const head = field(run, "head_sha");
  if (head !== sha) return `a check run for ${quote(String(head))}`;
  const app = field(run, "app", "id");
  if (check.app !== null && app !== check.app) {
    return `a check run of app ${quote(String(app))}`;
  }
  const status = field(run, "status");
  if (status !== "completed") return `check run ${quote(String(status))}`;
  const conclusion = field(run, "conclusion");
  if (conclusion !== "success") {
    return `check run concluded ${quote(String(conclusion))}`;
  }
  return null;
}

async function readStatuses(
  checks: GitHub,
  env: GuardEnv,
): Promise<Map<string, string>> {
  const url = `${API}/repos/${env.repo}/commits/${env.sha}/status?per_page=100`;
  const answer = await checks.send("GET", url);
  const data = okJson("GET", url, answer);
  if (nextLink(answer.link) !== null) {
    throw new ReadError(`the statuses of ${env.sha} have more than one page`);
  }
  // As for a check run: an answer for another commit says nothing about this one.
  const answered = field(data, "sha");
  if (answered !== env.sha) {
    throw new ReadError(
      `the statuses asked for ${env.sha} are for ${quote(String(answered))}`,
    );
  }
  const statuses = field(data, "statuses");
  const total = field(data, "total_count");
  if (!Array.isArray(statuses) || typeof total !== "number") {
    throw new ReadError(`the statuses of ${env.sha} are not a list`);
  }
  if (total > statuses.length) {
    throw new ReadError(
      `${env.sha} has ${total} statuses and the answer lists ${statuses.length}`,
    );
  }
  const states = new Map<string, string>();
  for (const entry of statuses) {
    const context = text(field(entry, "context"), "status context");
    const state = String(field(entry, "state"));
    // Two entries for one context would be a surprise; the one that is not success wins.
    if (states.get(context) !== undefined && state === "success") continue;
    states.set(context, state);
  }
  return states;
}

/**
 * Why the required checks do not show the head green, one line per check, or an empty list when they do. A check
 * is green when every latest run of that name (of the required app, when one is named) on the sha completed with
 * `success`; a check no app is named for and that has no run can be a commit status, which must be `success`.
 */
async function checkProblems(
  checks: GitHub,
  env: GuardEnv,
  required: readonly RequiredCheck[],
): Promise<string[]> {
  const problems: string[] = [];
  let statuses: Map<string, string> | null = null;
  for (const check of required) {
    const query = new URLSearchParams({
      check_name: check.context,
      filter: "latest",
      per_page: "100",
    });
    if (check.app !== null) query.set("app_id", String(check.app));
    const url = `${API}/repos/${env.repo}/commits/${env.sha}/check-runs?${query}`;
    const answer = await checks.send("GET", url);
    const data = okJson("GET", url, answer);
    if (nextLink(answer.link) !== null) {
      throw new ReadError(
        `the check runs ${checkLabel(check)} on ${env.sha} have more than one page`,
      );
    }
    const runs = field(data, "check_runs");
    const total = field(data, "total_count");
    if (!Array.isArray(runs) || typeof total !== "number") {
      throw new ReadError(
        `the check runs ${checkLabel(check)} on ${env.sha} are not a list`,
      );
    }
    if (total > runs.length) {
      throw new ReadError(
        `${env.sha} has ${total} check runs ${checkLabel(check)} and the answer lists ${runs.length}`,
      );
    }
    const named = runs.filter((run) => field(run, "name") === check.context);
    if (named.length === 0) {
      if (check.app !== null) {
        problems.push(`${checkLabel(check)}: no check run on ${env.sha}`);
        continue;
      }
      statuses ??= await readStatuses(checks, env);
      const state = statuses.get(check.context);
      if (state === undefined) {
        problems.push(
          `${checkLabel(check)}: no check run and no status on ${env.sha}`,
        );
      } else if (state !== "success") {
        problems.push(`${checkLabel(check)}: status ${quote(state)}`);
      }
      continue;
    }
    for (const run of named) {
      const problem = runProblem(run, check, env.sha);
      if (problem !== null) problems.push(`${checkLabel(check)}: ${problem}`);
    }
  }
  return problems;
}

/**
 * Decides whether the verdict may be submitted and with which body. Returns the plan, or null after
 * writing the refusal to the log; a refusal submits nothing.
 */
export async function guard(
  env: GuardEnv,
  fetch: Fetch,
  log: Log,
): Promise<Plan | null> {
  const invalid = validate(env);
  if (invalid !== null) {
    log(`::error::${invalid}`);
    return null;
  }
  const github = new GitHub(fetch, env.token);
  let pull: Pull;
  try {
    pull = await readPull(github, env);
  } catch (error) {
    log(`::error::could not read pull request #${env.pr}: ${message(error)}`);
    return null;
  }
  if (pull.state !== "open") {
    log(`::error::pull request #${env.pr} is ${quote(pull.state)}, not open`);
    return null;
  }
  if (pull.head !== env.sha) {
    log(
      `::error::sha ${env.sha} is not the head of pull request #${env.pr} (head is ${quote(pull.head)})`,
    );
    return null;
  }
  log(`sha ${env.sha} is the head of open pull request #${env.pr}`);
  if (env.verdict === "request-changes") {
    log("request-changes is submitted whatever the pull request changes");
    return { event: "REQUEST_CHANGES", body: env.body };
  }
  try {
    const checks = new GitHub(fetch, env.checksToken);
    return await guardApproval(github, checks, env, pull, log);
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    log(
      `::error::approve refused for pull request #${env.pr}: the guard could not read what it needs: ${error.message}`,
    );
    return null;
  }
}

async function guardApproval(
  github: GitHub,
  checks: GitHub,
  env: GuardEnv,
  pull: Pull,
  log: Log,
): Promise<Plan | null> {
  const repository = await github.json("GET", `/repos/${env.repo}`);
  const defaultBranch = text(
    field(repository, "default_branch"),
    "default branch",
  );
  // main dismisses an approval when a commit is pushed to a pull request that targets it; a branch
  // without that protection dismisses nothing, so an approval given there would outlive its head.
  if (pull.baseRepo !== env.repo || pull.baseRef !== defaultBranch) {
    log(
      `::error::approve refused for pull request #${env.pr}: it targets ${quote(pull.baseRef)} of ${quote(pull.baseRepo)}, not the default branch ${quote(defaultBranch)}; an approval is given only to a pull request that targets the default branch`,
    );
    return null;
  }
  const branch = await github.json(
    "GET",
    `/repos/${env.repo}/branches/${encodeURIComponent(defaultBranch)}`,
  );
  const base = text(field(branch, "commit", "sha"), "default branch commit");
  if (!SHA.test(base)) {
    throw new ReadError(`the default branch head is ${quote(base)}`);
  }
  // Both ends are commits, not names, so a tag named like the branch cannot change what is compared,
  // and the list is against the default branch whatever base the pull request names now or later.
  const compare = await github.json(
    "GET",
    `/repos/${env.repo}/compare/${base}...${env.sha}?per_page=1`,
  );
  const mergeBase = text(
    field(compare, "merge_base_commit", "sha"),
    "merge base commit",
  );
  if (!SHA.test(mergeBase)) {
    throw new ReadError(`the merge base is ${quote(mergeBase)}`);
  }
  // The checks ran on the head alone: a head behind the default branch was never checked together with
  // the commits it would be merged onto.
  const behind = field(compare, "behind_by");
  if (
    typeof behind !== "number" ||
    !Number.isSafeInteger(behind) ||
    behind < 0
  ) {
    throw new ReadError(
      `the comparison of ${base}...${env.sha} gives no count of commits behind`,
    );
  }
  if (behind > 0) {
    log(
      `::error::approve refused for pull request #${env.pr}: its head ${env.sha} is ${behind} commit${behind === 1 ? "" : "s"} behind ${quote(defaultBranch)} at ${base}`,
    );
    return null;
  }
  log(`head ${env.sha} is not behind ${quote(defaultBranch)} at ${base}`);
  const required = await requiredChecks(github, env, branch, defaultBranch);
  const problems = await checkProblems(checks, env, required);
  if (problems.length > 0) {
    log(
      `::error::approve refused for pull request #${env.pr}: not every required check is success on ${env.sha}`,
    );
    for (const problem of problems) log(`  ${problem}`);
    return null;
  }
  log(
    `every required check is success on ${env.sha}: ${required.map(checkLabel).join(", ")}`,
  );
  const files = field(compare, "files");
  if (!Array.isArray(files)) {
    throw new ReadError(
      `the comparison of ${base}...${env.sha} lists no files`,
    );
  }
  if (files.length >= COMPARE_FILE_LIMIT) {
    throw new ReadError(
      `the pull request changes ${files.length} or more files, and the comparison lists at most ${COMPARE_FILE_LIMIT}`,
    );
  }
  const changed: ChangedFile[] = files.map((file) => {
    const previous = field(file, "previous_filename");
    return {
      filename: text(field(file, "filename"), "file name"),
      status: text(field(file, "status"), "file status"),
      ...(typeof previous === "string" ? { previous_filename: previous } : {}),
    };
  });
  const matches = reservedMatches(changed);
  if (touchesPackageFile(changed)) {
    try {
      // For a link to a file the contents API answers with the target, by GitHub's reference (measured
      // only for a link to a directory, which it answers as `symlink`), so a link would take the version
      // out of sight; the tree's mode says what the entry is.
      const mode = await packageMode(github, env, env.sha);
      if (mode !== null && !REGULAR_FILE.includes(mode)) {
        matches.push({
          line: `${quote(PACKAGE_FILE)} (not a regular file at the head: mode ${quote(mode)})`,
        });
      } else {
        const before = packageVersion(
          await readPackage(github, env, mergeBase),
          mergeBase,
        );
        const after = packageVersion(
          mode === null ? null : await readPackage(github, env, env.sha),
          env.sha,
        );
        const match = versionMatch(before, after);
        if (match !== null) matches.push(match);
      }
    } catch (error) {
      if (!(error instanceof ReadError)) throw error;
      log(
        `::error::approve refused for pull request #${env.pr}: the guard could not read the package version: ${error.message}`,
      );
      if (matches.length > 0) {
        log(
          `owner-reserved files of pull request #${env.pr} (${matches.length}), each name in double quotes with escapes:`,
        );
        for (const match of matches) log(`  ${match.line}`);
      }
      return null;
    }
  }
  if (matches.length === 0) {
    log(
      `none of the ${changed.length} changed files is owner-reserved and the package version is unchanged`,
    );
    return { event: "APPROVE", body: env.body };
  }
  const listing = [
    `matched files of pull request #${env.pr} (${matches.length}), each name in double quotes with escapes:`,
    ...matches.map((match) => `  ${match.line}`),
  ];
  let reasons: string[];
  try {
    reasons = await notOwnReasons(github, env, pull);
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    log(
      `::error::approve refused for pull request #${env.pr}: it changes owner-reserved paths or the package version, and the guard could not read whose pull request it is: ${error.message}`,
    );
    for (const line of listing) log(line);
    return null;
  }
  const allowed = env.approveOwnerReserved === "true";
  if (reasons.length > 0) {
    log(
      `::error::approve refused for pull request #${env.pr}: it changes owner-reserved paths or the package version and is not the repository owner's own${allowed ? `; ${OWNER_INPUT} applies only to the owner's own pull request` : ""}`,
    );
    for (const reason of reasons) log(`not the owner's own: ${reason}`);
    for (const line of listing) log(line);
    return null;
  }
  if (!allowed) {
    log(
      `::error::approve refused for pull request #${env.pr}: the owner's own pull request changes owner-reserved paths or the package version; start the run with ${OWNER_INPUT} set to approve it`,
    );
    for (const line of listing) log(line);
    return null;
  }
  if (env.actor !== env.owner || env.triggeringActor !== env.owner) {
    log(
      `::error::approve refused for pull request #${env.pr}: ${OWNER_INPUT} counts only in a run the repository owner started, and this one was started by ${quote(env.actor)} (triggered by ${quote(env.triggeringActor)})`,
    );
    for (const line of listing) log(line);
    return null;
  }
  log(
    `the owner's own pull request #${env.pr} is approved with ${OWNER_INPUT}; the review body lists every matched file`,
  );
  for (const line of listing) log(line);
  return { event: "APPROVE", body: bodyWithMatches(env.body, matches) };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : quote(String(error));
}

/**
 * Submits the planned review on env.sha, then reads the head again. An approval on a head that moved, or
 * whose head cannot be read, is dismissed. A review that requests changes stays: it only blocks the merge.
 * Returns whether the run succeeded.
 */
export async function submit(
  env: GuardEnv,
  plan: Plan,
  fetch: Fetch,
  log: Log,
): Promise<boolean> {
  const github = new GitHub(fetch, env.token);
  const approving = plan.event === "APPROVE";
  let defaultBranch = "";
  if (approving) {
    try {
      defaultBranch = text(
        field(await github.json("GET", `/repos/${env.repo}`), "default_branch"),
        "default branch",
      );
    } catch (error) {
      log(
        `::error::could not read the default branch of ${quote(env.repo)}: ${message(error)}; nothing submitted`,
      );
      return false;
    }
  }
  let before: Pull;
  try {
    before = await readPull(github, env);
  } catch (error) {
    log(
      `::error::could not read pull request #${env.pr}: ${message(error)}; nothing submitted`,
    );
    return false;
  }
  if (before.head !== env.sha) {
    log(
      `::error::head of pull request #${env.pr} moved to ${quote(before.head)} after the guard looked at ${env.sha}; nothing submitted`,
    );
    return false;
  }
  const offDefault = (pull: Pull) =>
    approving && (pull.baseRepo !== env.repo || pull.baseRef !== defaultBranch);
  if (offDefault(before)) {
    log(
      `::error::pull request #${env.pr} now targets ${quote(before.baseRef)} of ${quote(before.baseRepo)}, not the default branch ${quote(defaultBranch)}; nothing submitted`,
    );
    return false;
  }
  let review: unknown;
  try {
    review = await github.json(
      "POST",
      `/repos/${env.repo}/pulls/${env.pr}/reviews`,
      {
        commit_id: env.sha,
        event: plan.event,
        body: plan.body,
      },
    );
  } catch (error) {
    log(
      `::error::submitting the review failed: ${message(error)}; whether GitHub created it anyway is unknown, so look at the reviews of pull request #${env.pr}`,
    );
    return false;
  }
  const id = field(review, "id");
  log(
    `submitted review ${quote(String(id))} (${quote(String(field(review, "state")))}) on ${quote(String(field(review, "commit_id")))}`,
  );
  // `changed` names what the log shows; `kind` is the same without any text the pull request's author
  // chose (a branch name can hold `@name`), for the dismissal message GitHub shows on the pull request.
  let changed: string | null;
  let kind = "";
  try {
    const pull = await readPull(github, env);
    if (pull.head !== env.sha) {
      changed = `its head is ${quote(pull.head)}, not ${env.sha}`;
      kind = "its head moved";
    } else if (offDefault(pull)) {
      changed = `it targets ${quote(pull.baseRef)} of ${quote(pull.baseRepo)}, not the default branch ${quote(defaultBranch)}`;
      kind = "it no longer targets the default branch";
    } else {
      changed = null;
    }
  } catch (error) {
    changed = `it cannot be read (${message(error)})`;
    kind = "it could not be read again";
  }
  if (changed === null) return true;
  if (plan.event === "REQUEST_CHANGES") {
    log(
      `::error::after the review was submitted, pull request #${env.pr} changed: ${changed}; review ${quote(String(id))} requests changes on ${env.sha} and stays`,
    );
    return false;
  }
  const moved = `after the approval on ${env.sha} was submitted, pull request #${env.pr} changed: ${changed}`;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) {
    log(
      `::error::${moved}; GitHub's answer named no review id, so the approval on ${env.sha} may still stand: dismiss it by hand on pull request #${env.pr}`,
    );
    return false;
  }
  const path = `/repos/${env.repo}/pulls/${env.pr}/reviews/${id}`;
  try {
    await github.json("PUT", `${path}/dismissals`, {
      message: `After this approval on ${env.sha} was submitted, ${kind}. The guard did not look at the pull request as it is now.`,
      event: "DISMISS",
    });
    log(`::error::${moved}; approval ${id} dismissed`);
    return false;
  } catch (error) {
    let state = "unknown";
    try {
      state = String(field(await github.json("GET", path), "state"));
    } catch {
      // The state stays unknown, which the message below says.
    }
    if (state === "DISMISSED") {
      log(`::error::${moved}; approval ${id} is dismissed`);
      return false;
    }
    log(
      `::error::${moved}; dismissing approval ${id} failed (${message(error)}), its state is ${quote(state)}, so it may still stand: dismiss review ${id} by hand on pull request #${env.pr}`,
    );
    return false;
  }
}

function envFrom(variables: NodeJS.ProcessEnv): GuardEnv {
  const get = (name: string) => variables[name] ?? "";
  return {
    token: get("GH_TOKEN"),
    checksToken: get("CHECKS_TOKEN"),
    repo: get("REPO"),
    owner: get("OWNER"),
    actor: get("ACTOR"),
    triggeringActor: get("TRIGGERING_ACTOR"),
    pr: get("PR"),
    sha: get("SHA"),
    verdict: get("VERDICT"),
    body: get("BODY"),
    approveOwnerReserved: get("APPROVE_OWNER_RESERVED"),
  };
}

/** The command line of review.yml: `guard` writes the plan into $RUNNER_TEMP, `submit` reads it. */
export async function main(
  args: readonly string[],
  variables: NodeJS.ProcessEnv,
  fetch: Fetch,
  log: Log,
): Promise<number> {
  const env = envFrom(variables);
  const temp = variables.RUNNER_TEMP ?? "";
  if (temp === "") {
    log(
      "::error::RUNNER_TEMP must name the directory that carries the plan from guard to submit",
    );
    return 1;
  }
  const planFile = join(temp, "review-plan.json");
  if (args[0] === "guard") {
    const plan = await guard(env, fetch, log);
    if (plan === null) return 1;
    writeFileSync(planFile, JSON.stringify(plan));
    return 0;
  }
  if (args[0] === "submit") {
    const plan = readPlan(planFile);
    if (plan === null) {
      log(
        `::error::no plan from the guard step at ${quote(planFile)}, so nothing is submitted`,
      );
      return 1;
    }
    return (await submit(env, plan, fetch, log)) ? 0 : 1;
  }
  log(
    `::error::usage: review-guard.ts guard|submit, got ${quote(args.join(" "))}`,
  );
  return 1;
}

function readPlan(file: string): Plan | null {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const event = field(data, "event");
  const body = field(data, "body");
  if (typeof body !== "string") return null;
  if (event === "APPROVE") return { event: "APPROVE", body };
  if (event === "REQUEST_CHANGES") return { event: "REQUEST_CHANGES", body };
  return null;
}

// Node runs the file by its real path, while argv[1] keeps the path it was given, which may pass through
// a link; comparing anything but the real paths would end the run green with nothing done.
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
    process.env,
    (url, init) => globalThis.fetch(url, init),
    (line) => process.stdout.write(`${line}\n`),
  );
}
