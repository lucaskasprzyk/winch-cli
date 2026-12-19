import { parse as parseYaml } from "yaml";
import { fieldKey } from "./fields.ts";
import {
  type Env,
  fileAt,
  gitOrFail,
  gitQuiet,
  repositoryRoot,
} from "./git.ts";
import { tokenVariable } from "./github/client.ts";
import type { Place } from "./metrics.ts";
import { STEP_NAMES } from "./steps.ts";
import {
  SIGNALS,
  type SignalMap,
  type SignalMapping,
} from "./tracker/contract.ts";

export const SETUP_PATH = ".winch/setup.yaml";
export const PLACES: readonly Place[] = ["local", "ci"];

const TOP_LEVEL_KEYS = [
  "version",
  "tracker",
  "checks",
  "product",
  "profiles",
  "allowed",
  "default",
  "steps",
  "limits",
  "merge",
  "person-merges",
  "metrics",
  "reviewer",
  "paths",
] as const;
const KEPT_SECTIONS = ["product"];
/** One entry of `person-merges`: as the setup writes it, and the path without a trailing `/`. */
export interface PersonMerge {
  entry: string;
  path: string;
}
/**
 * Who merges after a binding approve: a person (`manual`), or winch, once its conditions hold and
 * under the host's own rules (`auto`).
 */
export const MERGES = ["manual", "auto"] as const;
export type Merge = (typeof MERGES)[number];
/**
 * Where the metrics journal of a run on CI is collected: the branch of that name on origin, or
 * only the file in the clone, as outside CI.
 */
export const METRICS_ON_CI = ["winch-metrics", "file"] as const;
export type MetricsOnCi = (typeof METRICS_ON_CI)[number];
const REVIEWER_KEYS = ["identity", "weight"];
/** What a review counts for: `binding` counts toward the merge, `advisory` does not. */
export const WEIGHTS = ["advisory", "binding"] as const;
export type Weight = (typeof WEIGHTS)[number];
const KEPT_TRACKER_KEYS = ["close", "stage"];
const TRACKER_KEYS = [
  "tool",
  "signals",
  "allowed",
  "required-fields",
  "criteria-field",
  ...KEPT_TRACKER_KEYS,
];
/**
 * The field the take reads the criteria from when `tracker.criteria-field` is left out: the
 * label the repository's work item form gives it (`.github/ISSUE_TEMPLATE/work-item.yml`).
 */
export const DEFAULT_CRITERIA_FIELD = "Done when";
const TRACKER_TOOLS = ["github", "linear", "jira"] as const;
const PROFILE_KEYS = ["provider", "model", "effort", "account"];
const STEP_KEYS = ["local", "ci", "fallback"];
const LIMIT_KEYS = ["rounds", "fix-attempts", "budget-usd", "check-seconds"];
const KEPT_PATHS_KEYS = ["topics", "commit-topics", "archive"];
const PATHS_KEYS = ["vision", ...KEPT_PATHS_KEYS];
/** Where the vision file lies on the default branch when `paths.vision` is left out. */
export const DEFAULT_VISION_PATH = "docs/vision.md";
/**
 * How long each command of `checks` may run when `limits.check-seconds` is left out. Unlike the
 * other limits, leaving this one out does not lift it: a check that never ends would hold a run
 * nobody watches for good.
 */
export const DEFAULT_CHECK_SECONDS = 600;
/**
 * The longest `limits.check-seconds`: Node's timers hold at most 2^31 - 1 ms and take a longer
 * delay as 1 ms, which would end every check at once.
 */
export const MAX_CHECK_SECONDS = Math.floor((2 ** 31 - 1) / 1000);
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type TrackerTool = (typeof TRACKER_TOOLS)[number];

export type Account =
  | { kind: "subscription" }
  | { kind: "secret"; name: string };

export interface Profile {
  provider: string;
  model: string;
  effort: string | null;
  account: Account;
}

export interface StepProfiles {
  local: string | null;
  ci: string | null;
  /** Kept for the runner; not acted on yet. */
  fallback: string | null;
}

export interface Setup {
  version: 1;
  tracker: {
    tool: TrackerTool;
    signals: SignalMap;
    /**
     * Who may start a run on CI by setting the `run` signal, as the tracker names them. Empty
     * when the key is left out or empty, which lets nobody start one.
     */
    allowed: string[];
    /**
     * The fields an item's description must hold before it is taken, by name as the setup
     * writes them; empty when the key is left out or empty. The criteria field is required
     * besides them.
     */
    requiredFields: string[];
    /** The field the take reads the criteria from; `DEFAULT_CRITERIA_FIELD` when left out. */
    criteriaField: string;
    /** The tracker keys that are parsed and kept but not acted on yet. */
    kept: Record<string, unknown>;
  };
  profiles: Map<string, Profile>;
  allowed: Record<Place, string[]>;
  default: Record<Place, string | null>;
  steps: Map<string, StepProfiles>;
  /**
   * The repository's own commands, run in order by `/bin/sh -c` after the agent of a step that
   * changes code (docs/setup.md, "checks"). Empty when the key is left out.
   */
  checks: string[];
  limits: {
    rounds: number | null;
    fixAttempts: number | null;
    budgetUsd: number | null;
    /** How long each command of `checks` may run, in seconds; never null. */
    checkSeconds: number;
  };
  /**
   * Who reviews the change, and what the code review counts for in each place (#67). Locally it is
   * always `advisory`; on CI `advisory` when left out.
   */
  reviewer: {
    /**
     * The account a binding review is published under, as the code host names its accounts (on
     * GitHub an app is `name[bot]`); null when left out.
     */
    identity: string | null;
    weight: Record<Place, Weight>;
  };
  /** Who merges the pull request of an approved item (#68); `manual` when left out. */
  merge: Merge;
  /**
   * The paths a person merges also with `merge: auto` (#177), in the setup's order; empty when
   * left out. `entry` is as the setup writes it, `path` without the one `/` that may end it.
   */
  personMerges: PersonMerge[];
  /** Where the metrics journal is collected (#71); outside CI it is always the file. */
  metrics: { ci: MetricsOnCi };
  paths: {
    /** The vision file, relative to the repository root, as winch reads it from the default branch. */
    vision: string;
    /** The keys of `paths` that are parsed and kept but not acted on yet. */
    kept: Record<string, unknown>;
  };
  /** Top-level sections that are parsed and kept but not acted on yet. */
  kept: Record<string, unknown>;
}

export interface LoadedSetup {
  setup: Setup;
  /** The remote-tracking ref the file was read from, such as `origin/main`. */
  ref: string;
  /** The full hash of the commit the file was read from. */
  commit: string;
  /** The setup file exactly as that commit holds it. */
  bytes: Buffer;
}

export interface ResolvedProfile {
  name: string;
  profile: Profile;
}

export interface GitOptions {
  remote?: string;
  /** The environment git runs with; defaults to the process environment. */
  env?: Env;
}

export class SetupError extends Error {
  override name = "SetupError";
}

/**
 * Reads the setup file from the default branch of the remote, never from the working tree
 * or the current branch, so the item being worked on cannot change the rules of its own run.
 * It reads the local remote-tracking ref as it is and does not fetch, so it is only as
 * trustworthy as that ref: anything that can write to the clone can move it.
 * `loadSetupFromRemote` asks the remote instead.
 */
export function loadSetup(
  repoDir: string,
  options: GitOptions = {},
): LoadedSetup {
  const remote = options.remote ?? "origin";
  repositoryRoot(repoDir, options.env);
  const ref = recordedDefaultBranch(repoDir, remote, options.env);
  const commit = gitQuiet(
    repoDir,
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    options.env,
  );
  if (commit === null) {
    throw new SetupError(
      `the default branch ${ref} is not available; run "git fetch ${remote}" first`,
    );
  }
  return readSetupAt(repoDir, ref, commit, options.env);
}

/**
 * Asks the remote which branch is its default, fetches that branch into its remote-tracking
 * ref and reads the setup from the commit just fetched. A refresh that fails is an error;
 * it never falls back to what the clone already holds.
 */
export function loadSetupFromRemote(
  repoDir: string,
  options: GitOptions = {},
): LoadedSetup {
  repositoryRoot(repoDir, options.env);
  const { ref, commit } = refreshDefaultBranch(repoDir, options);
  return readSetupAt(repoDir, ref, commit, options.env);
}

/** Fetches the remote's default branch and records it as `refs/remotes/<remote>/HEAD`. */
export function refreshDefaultBranch(
  repoDir: string,
  options: GitOptions = {},
): { ref: string; commit: string } {
  const remote = options.remote ?? "origin";
  const listed = gitOrFail(
    repoDir,
    ["ls-remote", "--symref", remote, "HEAD"],
    `cannot ask ${remote} for its default branch`,
    options.env,
  );
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed)?.[1];
  if (branch === undefined) {
    throw new SetupError(
      `${remote} did not name its default branch (its HEAD is not a branch); set the remote's default branch`,
    );
  }
  const tracking = `refs/remotes/${remote}/${branch}`;
  gitOrFail(
    repoDir,
    [
      "fetch",
      "--quiet",
      "--no-tags",
      remote,
      `+refs/heads/${branch}:${tracking}`,
    ],
    `cannot fetch the default branch ${branch} from ${remote}`,
    options.env,
  );
  gitOrFail(
    repoDir,
    ["symbolic-ref", `refs/remotes/${remote}/HEAD`, tracking],
    `cannot record ${remote}/${branch} as the default branch of ${remote}`,
    options.env,
  );
  const commit = gitOrFail(
    repoDir,
    ["rev-parse", "--verify", `${tracking}^{commit}`],
    `cannot resolve ${remote}/${branch} after fetching it`,
    options.env,
  );
  return { ref: `${remote}/${branch}`, commit };
}

function readSetupAt(
  repoDir: string,
  ref: string,
  commit: string,
  env: Env | undefined,
): LoadedSetup {
  const entry = fileAt(repoDir, commit, SETUP_PATH, env);
  if (entry.kind === "absent") {
    throw new SetupError(`${SETUP_PATH} does not exist on ${ref} at ${commit}`);
  }
  if (entry.kind === "other") {
    throw new SetupError(
      `${SETUP_PATH} on ${ref} at ${commit} is not a regular file: ${entry.what}`,
    );
  }
  return {
    setup: parseSetup(entry.content.toString("utf8")),
    ref,
    commit,
    bytes: entry.content,
  };
}

function recordedDefaultBranch(
  repoDir: string,
  remote: string,
  env: Env | undefined,
): string {
  const head = gitQuiet(
    repoDir,
    ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`],
    env,
  );
  const prefix = "refs/remotes/";
  if (head?.startsWith(prefix)) return head.slice(prefix.length);
  throw new SetupError(
    `the default branch of ${remote} is not recorded (refs/remotes/${remote}/HEAD is missing); run "git remote set-head ${remote} --auto" to record it`,
  );
}

/** Parses and validates the text of a setup file (schema version 1). */
export function parseSetup(text: string): Setup {
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (error) {
    throw new SetupError(
      `${SETUP_PATH} is not valid YAML: ${(error as Error).message}`,
    );
  }
  return validateSetup(data);
}

/** Validates parsed setup data and reports every problem found, each with the key it concerns. */
export function validateSetup(data: unknown): Setup {
  const cycle = cyclicPath(data, "the setup", []);
  if (cycle !== null) {
    throw new SetupError(`${cycle} is a YAML alias of a node that holds it`);
  }
  const errors: string[] = [];
  const v = new Validator(errors);
  const root = v.object(data, "the setup");
  if (root === null) throw new SetupError(errors.join("\n"));
  v.knownKeys(root, TOP_LEVEL_KEYS, "the top level");

  if (!Object.hasOwn(root, "version")) errors.push("version is missing");
  else if (root.version !== 1) {
    errors.push(`version must be 1, got ${JSON.stringify(root.version)}`);
  }

  const profiles = v.profiles(root.profiles);
  // Compared with every declared name, so a profile with its own error is not also reported as unknown.
  const declared = new Set(
    typeof root.profiles === "object" && root.profiles !== null
      ? Object.keys(root.profiles)
      : [],
  );
  const known = (name: string | null, path: string) => {
    if (name !== null && !declared.has(name)) {
      errors.push(`${path} names the unknown profile "${name}"`);
    }
    return name;
  };

  const allowedRaw = v.section(root.allowed, "allowed");
  const defaultRaw = v.section(root.default, "default");
  const allowed = { local: [] as string[], ci: [] as string[] };
  const defaults = { local: null as string | null, ci: null as string | null };
  if (allowedRaw !== null) {
    v.knownKeys(allowedRaw, PLACES, "allowed");
    for (const place of PLACES) {
      allowed[place] = v.names(allowedRaw[place], `allowed.${place}`);
      for (const name of allowed[place]) known(name, `allowed.${place}`);
    }
  }
  if (defaultRaw !== null) {
    v.knownKeys(defaultRaw, PLACES, "default");
    for (const place of PLACES) {
      defaults[place] = known(
        v.optionalString(defaultRaw[place], `default.${place}`),
        `default.${place}`,
      );
    }
  }

  const steps = new Map<string, StepProfiles>();
  const stepsRaw = v.section(root.steps, "steps");
  if (stepsRaw !== null) v.knownKeys(stepsRaw, STEP_NAMES, "steps");
  for (const [step, value] of Object.entries(stepsRaw ?? {})) {
    const path = `steps.${step}`;
    const entry = v.object(value, path);
    if (entry === null) continue;
    v.knownKeys(entry, STEP_KEYS, path);
    const pick = (key: string) =>
      known(v.optionalString(entry[key], `${path}.${key}`), `${path}.${key}`);
    steps.set(step, {
      local: pick("local"),
      ci: pick("ci"),
      fallback: pick("fallback"),
    });
  }

  const limits = {
    rounds: null,
    fixAttempts: null,
    budgetUsd: null,
    checkSeconds: DEFAULT_CHECK_SECONDS,
  } as Setup["limits"];
  const limitsRaw = v.section(root.limits, "limits");
  if (limitsRaw !== null) {
    v.knownKeys(limitsRaw, LIMIT_KEYS, "limits");
    limits.rounds = v.count(limitsRaw.rounds, "limits.rounds", 1);
    limits.fixAttempts = v.count(
      limitsRaw["fix-attempts"],
      "limits.fix-attempts",
      0,
    );
    limits.budgetUsd = v.amount(limitsRaw["budget-usd"], "limits.budget-usd");
    const checkSeconds = v.count(
      limitsRaw["check-seconds"],
      "limits.check-seconds",
      1,
    );
    if (checkSeconds !== null && checkSeconds > MAX_CHECK_SECONDS) {
      v.errors.push(
        `limits.check-seconds must be at most ${MAX_CHECK_SECONDS} (about 24 days), got ${checkSeconds}`,
      );
    }
    limits.checkSeconds =
      checkSeconds !== null && checkSeconds <= MAX_CHECK_SECONDS
        ? checkSeconds
        : DEFAULT_CHECK_SECONDS;
  }
  const checks = v.commands(root.checks, "checks");

  // Compared here rather than only when a step runs, so that `winch check` and the merge of
  // the setup already show a name that can never run where it is used.
  if (allowedRaw !== null) {
    const allowedIn = (name: string | null, place: Place, path: string) => {
      if (
        name !== null &&
        declared.has(name) &&
        !allowed[place].includes(name)
      ) {
        errors.push(
          `${path} names the profile "${name}", which allowed.${place} does not list`,
        );
      }
    };
    for (const place of PLACES) {
      allowedIn(defaults[place], place, `default.${place}`);
    }
    for (const [step, entry] of steps) {
      const places = PLACES.filter((place) => entry[place] !== null);
      for (const place of places) {
        allowedIn(entry[place], place, `steps.${step}.${place}`);
        allowedIn(entry.fallback, place, `steps.${step}.fallback`);
      }
      if (entry.fallback !== null && places.length === 0) {
        errors.push(
          `steps.${step}.fallback stands in for the step's own profile, but steps.${step} names none for local or ci`,
        );
      }
    }
  }

  const tracker = v.tracker(root.tracker);
  const paths = v.paths(root.paths);
  const reviewer = v.reviewer(root.reviewer);
  const merge = v.merge(root.merge);
  const personMerges = v.personMerges(root["person-merges"]);
  const metrics = v.metrics(root.metrics);

  const kept: Record<string, unknown> = {};
  for (const key of KEPT_SECTIONS) {
    if (Object.hasOwn(root, key)) kept[key] = root[key];
  }

  if (errors.length > 0) throw new SetupError(errors.join("\n"));
  return {
    version: 1,
    tracker,
    profiles,
    allowed,
    default: defaults,
    steps,
    checks,
    limits,
    reviewer,
    merge,
    personMerges,
    metrics,
    paths,
    kept,
  };
}

/** Whether the code review in this place is a native review that counts toward the merge (#67). */
export function bindingReview(setup: Setup, place: Place): boolean {
  return setup.reviewer.weight[place] === "binding";
}

/** Whether the metrics journal of a run in this place is collected on the branch (#71). */
export function journalOnBranch(setup: Setup, place: Place): boolean {
  return place === "ci" && setup.metrics.ci === "winch-metrics";
}

/** The default profile for a place; it must be allowed there. */
export function defaultProfile(setup: Setup, place: Place): ResolvedProfile {
  const name = setup.default[place];
  if (name === null) throw new SetupError(`default.${place} is not set`);
  return allowedProfile(setup, name, place);
}

/** The profile a step runs with in a place: the step's own entry for the place, else the default. */
export function resolveProfile(
  setup: Setup,
  step: string,
  place: Place,
): ResolvedProfile {
  const name = setup.steps.get(step)?.[place] ?? null;
  return name === null
    ? defaultProfile(setup, place)
    : allowedProfile(setup, name, place);
}

function allowedProfile(
  setup: Setup,
  name: string,
  place: Place,
): ResolvedProfile {
  const allowed = setup.allowed[place];
  if (!allowed.includes(name)) {
    const list = allowed.length === 0 ? "none" : allowed.join(", ");
    throw new SetupError(
      `profile "${name}" is not allowed on ${place} (allowed.${place}: ${list})`,
    );
  }
  const profile = setup.profiles.get(name);
  if (profile === undefined) {
    throw new SetupError(`profile "${name}" is not defined in profiles`);
  }
  return { name, profile };
}

export function formatAccount(account: Account): string {
  return account.kind === "subscription"
    ? "subscription"
    : `secret:${account.name}`;
}

type Obj = Record<string, unknown>;

class Validator {
  readonly errors: string[];

  constructor(errors: string[]) {
    this.errors = errors;
  }

  object(value: unknown, path: string): Obj | null {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Obj;
    }
    this.errors.push(
      value === null
        ? `${path} must be a mapping, got null (leave the key out instead)`
        : `${path} must be a mapping`,
    );
    return null;
  }

  /** A section that may be left out; given, it must be a mapping, and null is not one. */
  section(value: unknown, path: string): Obj | null {
    return value === undefined ? {} : this.object(value, path);
  }

  knownKeys(value: Obj, keys: readonly string[], path: string): void {
    for (const key of Object.keys(value)) {
      if (!keys.includes(key))
        this.errors.push(`unknown key "${key}" in ${path}`);
    }
  }

  string(value: unknown, path: string): string | null {
    if (typeof value === "string" && value.trim() !== "") return value;
    this.errors.push(
      value === undefined
        ? `${path} is missing`
        : `${path} must be a non-empty string`,
    );
    return null;
  }

  optionalString(value: unknown, path: string): string | null {
    return value === undefined || value === null
      ? null
      : this.string(value, path);
  }

  names(value: unknown, path: string, what = "profile names"): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.errors.push(`${path} must be a list of ${what}`);
      return [];
    }
    return value.flatMap((item, i) => this.string(item, `${path}[${i}]`) ?? []);
  }

  /**
   * A list of field names, each a non-empty string on one line, no two of them the same field
   * (`fieldKey`). Left out or empty (`null`), the list is empty.
   */
  fieldNames(value: unknown, path: string): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.errors.push(`${path} must be a list of field names`);
      return [];
    }
    const names: string[] = [];
    for (const [i, item] of value.entries()) {
      const name = this.string(item, `${path}[${i}]`);
      if (name === null || !this.fieldName(name, `${path}[${i}]`)) continue;
      if (names.some((other) => fieldKey(other) === fieldKey(name))) {
        this.errors.push(
          `${path}[${i}] names the field ${JSON.stringify(name)} a second time`,
        );
        continue;
      }
      names.push(name);
    }
    return names;
  }

  /**
   * Whether `name` can be a heading's text: one line, no control character, and no run of `#`
   * at its end after white space (or alone), which a heading drops as its closing sequence.
   */
  fieldName(name: string, path: string): boolean {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what it looks for
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      this.errors.push(
        `${path} must be one line without control characters, as a heading is, got ${JSON.stringify(name)}`,
      );
      return false;
    }
    if (/(?:^|\s)#+$/.test(name.trim())) {
      this.errors.push(
        `${path} must not end in a run of "#" after a space: a heading drops it ("### Done when ##" is the field "Done when"), so no field has that name, got ${JSON.stringify(name)}`,
      );
      return false;
    }
    return true;
  }

  /**
   * A list of commands, each a text with something besides white space in it. Left out, the
   * list is empty; `null` is an error, as for a section, because `checks:` with nothing after
   * it more likely lost its commands than meant none.
   */
  commands(value: unknown, path: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      this.errors.push(
        value === null
          ? `${path} must be a list of commands, got null (leave the key out instead)`
          : `${path} must be a list of commands`,
      );
      return [];
    }
    return value.flatMap((item, i) => {
      const command = this.string(item, `${path}[${i}]`);
      if (command?.includes("\0")) {
        this.errors.push(`${path}[${i}] holds a NUL character`);
        return [];
      }
      return command ?? [];
    });
  }

  /**
   * `person-merges`: the paths a person merges also with `merge: auto` (#177). Left out, it is
   * empty; `null` and anything but a list are errors. Each entry is judged by its form only: a
   * whole file or directory, relative to the repository root, no `*`, and no white space at an
   * end. That the path exists is not checked.
   */
  personMerges(value: unknown): PersonMerge[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      this.errors.push(
        value === null
          ? "person-merges must be a list of paths, got null (leave the key out instead)"
          : `person-merges must be a list of paths, got ${JSON.stringify(value)}`,
      );
      return [];
    }
    const list: PersonMerge[] = [];
    value.forEach((item, i) => {
      const at = `person-merges[${i}]`;
      const said = JSON.stringify(item);
      if (typeof item !== "string" || item === "") {
        this.errors.push(`${at} must be a non-empty text, got ${said}`);
        return;
      }
      if (item !== item.trim()) {
        this.errors.push(
          `${at} must have no white space at its start or end, got ${said}`,
        );
        return;
      }
      if (item.includes("*")) {
        this.errors.push(
          `${at} is not read as a pattern, so "*" is not allowed: list a directory to cover everything below it, got ${said}`,
        );
        return;
      }
      const path = item.endsWith("/") ? item.slice(0, -1) : item;
      const problem = repositoryPathProblem(path);
      if (problem !== null) {
        this.errors.push(`${at} ${problem}, got ${said}`);
        return;
      }
      list.push({ entry: item, path });
    });
    return list;
  }

  count(value: unknown, path: string, min: number): number | null {
    if (value === undefined || value === null) return null;
    if (Number.isInteger(value) && (value as number) >= min)
      return value as number;
    this.errors.push(`${path} must be a whole number of at least ${min}`);
    return null;
  }

  amount(value: unknown, path: string): number | null {
    if (value === undefined || value === null) return null;
    if (typeof value === "number" && Number.isFinite(value) && value > 0)
      return value;
    this.errors.push(`${path} must be a positive number`);
    return null;
  }

  profiles(value: unknown): Map<string, Profile> {
    const profiles = new Map<string, Profile>();
    const raw = this.section(value, "profiles");
    for (const [name, entry] of Object.entries(raw ?? {})) {
      const path = `profiles.${name}`;
      const fields = this.object(entry, path);
      if (fields === null) continue;
      this.knownKeys(fields, PROFILE_KEYS, path);
      const provider = this.string(fields.provider, `${path}.provider`);
      const model = this.string(fields.model, `${path}.model`);
      const effort = this.optionalString(fields.effort, `${path}.effort`);
      const account = this.account(fields.account, `${path}.account`);
      if (provider !== null && model !== null && account !== null) {
        profiles.set(name, { provider, model, effort, account });
      }
    }
    return profiles;
  }

  account(value: unknown, path: string): Account | null {
    const text = this.string(value, path);
    if (text === null) return null;
    if (text === "subscription") return { kind: "subscription" };
    const name = text.startsWith("secret:")
      ? text.slice("secret:".length)
      : null;
    if (name !== null && SECRET_NAME.test(name)) {
      if (tokenVariable(name) === undefined) return { kind: "secret", name };
      this.errors.push(
        `${path} names ${name}, which holds winch's own GitHub token; an agent never gets it`,
      );
      return null;
    }
    this.errors.push(
      `${path} must be "subscription" or "secret:NAME" with NAME an environment variable name, got "${text}"`,
    );
    return null;
  }

  tracker(value: unknown): Setup["tracker"] {
    const tracker: Setup["tracker"] = {
      tool: "github",
      signals: {
        ready: { label: "winch:ready" },
        run: { label: "winch:run" },
        "needs-human": { label: "winch:needs-human" },
      },
      allowed: [],
      requiredFields: [],
      criteriaField: DEFAULT_CRITERIA_FIELD,
      kept: {},
    };
    const raw = this.section(value, "tracker");
    if (raw === null) return tracker;
    this.knownKeys(raw, TRACKER_KEYS, "tracker");
    if (raw.tool !== undefined) {
      if (TRACKER_TOOLS.includes(raw.tool as TrackerTool)) {
        tracker.tool = raw.tool as TrackerTool;
      } else {
        this.errors.push(
          `tracker.tool must be one of ${TRACKER_TOOLS.join(", ")}, got ${JSON.stringify(raw.tool)}`,
        );
      }
    }
    const signals = this.section(raw.signals, "tracker.signals");
    if (signals !== null) {
      this.knownKeys(signals, SIGNALS, "tracker.signals");
      for (const signal of SIGNALS) {
        if (signals[signal] === undefined) continue;
        const mapping = this.signal(
          signals[signal],
          `tracker.signals.${signal}`,
        );
        if (mapping !== null) tracker.signals[signal] = mapping;
      }
      const ready = tracker.signals.ready;
      const replacing = (["run", "needs-human"] as const).filter(
        (signal) => "status" in tracker.signals[signal],
      );
      if ("status" in ready && replacing.length > 0) {
        this.errors.push(
          `tracker.signals.ready must be a label while ${replacing.map((signal) => `tracker.signals.${signal}`).join(" and ")} ${replacing.length === 1 ? "is a status" : "are statuses"}: an item has one status, so setting ${replacing.join(" or ")} would take ready away, and the take asks for ready`,
        );
      }
    }
    tracker.allowed = this.names(
      raw.allowed,
      "tracker.allowed",
      "names of the tracker's users",
    );
    for (const name of tracker.allowed) {
      // Names are compared as written, so such an entry would match nobody.
      if (name !== name.trim()) {
        this.errors.push(
          `tracker.allowed names ${JSON.stringify(name)}, which has white space at an end and so matches nobody; write it without`,
        );
      }
    }
    tracker.requiredFields = this.fieldNames(
      raw["required-fields"],
      "tracker.required-fields",
    );
    const criteria = this.optionalString(
      raw["criteria-field"],
      "tracker.criteria-field",
    );
    if (
      criteria !== null &&
      this.fieldName(criteria, "tracker.criteria-field")
    ) {
      tracker.criteriaField = criteria;
    }
    for (const key of KEPT_TRACKER_KEYS) {
      if (Object.hasOwn(raw, key)) tracker.kept[key] = raw[key];
    }
    return tracker;
  }

  merge(value: unknown): Merge {
    if (value === undefined) return "manual";
    if (MERGES.includes(value as Merge)) return value as Merge;
    this.errors.push(
      `merge must be one of ${MERGES.join(", ")}, got ${JSON.stringify(value)}`,
    );
    return "manual";
  }

  /** `metrics`: `ci`, where the journal of a run on CI is collected; nothing else is a choice. */
  metrics(value: unknown): Setup["metrics"] {
    const metrics: Setup["metrics"] = { ci: "winch-metrics" };
    const raw = this.section(value, "metrics");
    if (raw === null) return metrics;
    this.knownKeys(raw, ["ci"], "metrics");
    const given = raw.ci;
    if (given === undefined || given === null) return metrics;
    if (METRICS_ON_CI.includes(given as MetricsOnCi)) {
      metrics.ci = given as MetricsOnCi;
    } else {
      this.errors.push(
        `metrics.ci must be one of ${METRICS_ON_CI.join(", ")}, got ${JSON.stringify(given)}`,
      );
    }
    return metrics;
  }

  /**
   * `reviewer`: `identity`, the account as the host names it, and `weight` per place. Locally a
   * review is advisory, so `weight.local` takes only `advisory`; a binding review on CI needs the
   * identity, whose verdict the run reads from the pull request.
   */
  reviewer(value: unknown): Setup["reviewer"] {
    const reviewer: Setup["reviewer"] = {
      identity: null,
      weight: { local: "advisory", ci: "advisory" },
    };
    const raw = this.section(value, "reviewer");
    if (raw === null) return reviewer;
    this.knownKeys(raw, REVIEWER_KEYS, "reviewer");
    const identity = this.optionalString(raw.identity, "reviewer.identity");
    if (identity !== null) {
      // `app:<slug>` is the form the example of 0.1.0 documented; a GitHub App's account is
      // named `<slug>[bot]`.
      const account = identity.startsWith("app:")
        ? `${identity.slice("app:".length)}[bot]`
        : identity;
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what it looks for
      if (/^(?:\[bot\])?$|[\s:\u0000-\u001f\u007f]/.test(account)) {
        this.errors.push(
          `reviewer.identity names the account whose native review counts, as the code host names it ("winch-reviewer[bot]"), or a GitHub App by its slug ("app:winch-reviewer"), with no white space, control character or other ":", got ${JSON.stringify(identity)}`,
        );
      } else {
        reviewer.identity = account;
      }
    }
    const weight = this.section(raw.weight, "reviewer.weight");
    if (weight !== null) {
      this.knownKeys(weight, PLACES, "reviewer.weight");
      for (const place of PLACES) {
        const given = weight[place];
        if (given === undefined || given === null) continue;
        if (!WEIGHTS.includes(given as Weight)) {
          this.errors.push(
            `reviewer.weight.${place} must be one of ${WEIGHTS.join(", ")}, got ${JSON.stringify(given)}`,
          );
          continue;
        }
        if (place === "local" && given === "binding") {
          this.errors.push(
            "reviewer.weight.local must be advisory: a review of a local run never counts toward the merge, which a person decides",
          );
          continue;
        }
        reviewer.weight[place] = given as Weight;
      }
    }
    if (reviewer.weight.ci === "binding" && reviewer.identity === null) {
      this.errors.push(
        "reviewer.weight.ci is binding, which needs reviewer.identity: the account whose native review on the pull request counts",
      );
    }
    return reviewer;
  }

  paths(value: unknown): Setup["paths"] {
    const paths: Setup["paths"] = { vision: DEFAULT_VISION_PATH, kept: {} };
    const raw = this.section(value, "paths");
    if (raw === null) return paths;
    this.knownKeys(raw, PATHS_KEYS, "paths");
    const vision = this.optionalString(raw.vision, "paths.vision");
    if (vision !== null) {
      const problem = repositoryPathProblem(vision);
      if (problem === null) paths.vision = vision;
      else
        this.errors.push(
          `paths.vision ${problem}, got ${JSON.stringify(vision)}`,
        );
    }
    for (const key of KEPT_PATHS_KEYS) {
      if (Object.hasOwn(raw, key)) paths.kept[key] = raw[key];
    }
    return paths;
  }

  signal(value: unknown, path: string): SignalMapping | null {
    const raw = this.object(value, path);
    if (raw === null) return null;
    this.knownKeys(raw, ["label", "status"], path);
    const keys = Object.keys(raw).filter(
      (k) => k === "label" || k === "status",
    );
    if (keys.length !== 1) {
      this.errors.push(`${path} must have exactly one of label or status`);
      return null;
    }
    const key = keys[0] as "label" | "status";
    const text = this.string(raw[key], `${path}.${key}`);
    if (text === null) return null;
    return key === "label" ? { label: text } : { status: text };
  }
}

/**
 * Why `path` is not a path inside the repository that winch can look up in a commit's tree, or
 * null. Such a path comes from the setup and is read by winch, so it must stay inside the
 * repository: relative to its root, `/` between directories, and no empty, `.` or `..` part.
 */
export function repositoryPathProblem(path: string): string | null {
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    return "must be relative to the repository root, not an absolute path";
  }
  if (path.includes("\\")) {
    return "must use / between directories, not \\";
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what it looks for
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    return "must not hold a control character";
  }
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return 'must name a file inside the repository, with no empty, "." or ".." part';
  }
  return null;
}

/**
 * The path of the first value that holds itself, which YAML can only build with an alias of
 * one of its own ancestors, or null. Other error messages print values, which a cycle breaks.
 */
function cyclicPath(
  value: unknown,
  path: string,
  ancestors: readonly unknown[],
): string | null {
  if (typeof value !== "object" || value === null) return null;
  if (ancestors.includes(value)) return path;
  const inside = [...ancestors, value];
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((item, index) => [`${path}[${index}]`, item])
    : Object.entries(value).map(([key, item]) => [
        path === "the setup" ? key : `${path}.${key}`,
        item,
      ]);
  for (const [childPath, child] of entries) {
    const found = cyclicPath(child, childPath, inside);
    if (found !== null) return found;
  }
  return null;
}
