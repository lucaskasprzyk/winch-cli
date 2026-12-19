import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { type Env, fileAt } from "./git.ts";
import { tokenVariable } from "./github/client.ts";
import type { LaunchAdapter } from "./launch/contract.ts";
import type { Place } from "./metrics.ts";
import {
  type Account,
  formatAccount,
  type LoadedSetup,
  type Profile,
  type ResolvedProfile,
  resolveProfile,
  SETUP_PATH,
  type Setup,
} from "./setup.ts";
import { STEP_NAMES } from "./steps.ts";

export type { Env };

/** The command a provider's subscription account starts locally. */
export const PROVIDER_COMMANDS: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "codex",
};

export interface CheckResult {
  place: Place;
  /** Lines for stdout, each without a line break. */
  lines: string[];
  /**
   * Why a step's profile cannot be resolved, then why a profile a step would use cannot start
   * in the order of the lines; each reason once. Empty when every one of them can start.
   */
  failures: string[];
}

/**
 * The value under a name the table itself holds, never one it inherits, such as `toString`.
 * Every name that comes from the setup or the command line is read this way, environment
 * variables an account names included.
 */
export function lookup<T>(
  table: Readonly<Record<string, T>>,
  name: string,
): T | undefined {
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

/** Why a profile's provider cannot be started, or null when it has a launch adapter. */
export function launcherFailure(
  launchers: Readonly<Record<string, LaunchAdapter>>,
  profileName: string,
  provider: string,
): string | null {
  return lookup(launchers, provider) === undefined
    ? `profile "${profileName}" uses provider ${provider}, which has no launch adapter`
    : null;
}

export function placeFromEnv(env: Env): Place {
  return isSet(env.GITHUB_ACTIONS) || isSet(env.CI) ? "ci" : "local";
}

/** A profile the steps would start in a place, with the steps that would start it. */
export interface ProfileInUse {
  name: string;
  profile: Profile;
  steps: string[];
}

/**
 * The profiles `winch step` would start for the steps of `winch run` in the place, each once:
 * the default first when a step uses it, then the others in the order of their first step.
 * `steps.<step>.fallback` is not among them, since no step starts it, and neither is a default
 * no step uses. A step whose profile cannot be resolved gives its reason instead, each once.
 */
export function profilesInUse(
  setup: Setup,
  place: Place,
): { profiles: ProfileInUse[]; failures: string[] } {
  const profiles: ProfileInUse[] = [];
  const failures: string[] = [];
  for (const step of STEP_NAMES) {
    let resolved: ResolvedProfile;
    try {
      resolved = resolveProfile(setup, step, place);
    } catch (error) {
      const reason = (error as Error).message;
      if (!failures.includes(reason)) failures.push(reason);
      continue;
    }
    const known = profiles.find((entry) => entry.name === resolved.name);
    if (known === undefined) {
      profiles.push({ ...resolved, steps: [step] });
    } else {
      known.steps.push(step);
    }
  }
  const first = profiles.findIndex(
    (entry) => entry.name === setup.default[place],
  );
  if (first > 0) profiles.unshift(...profiles.splice(first, 1));
  return { profiles, failures };
}

/**
 * Tells whether every profile the steps would start in the place can start without a human:
 * its provider has one of the launch adapters `winch step` would use, its account can start,
 * and the command the adapter starts is on PATH. It looks only at the environment and PATH; it
 * never calls a model.
 */
export function checkSetup(
  loaded: LoadedSetup,
  place: Place,
  env: Env,
  launchers: Readonly<Record<string, LaunchAdapter>>,
  platform: NodeJS.Platform = process.platform,
): CheckResult {
  const lines = [
    `Place: ${place}`,
    `Setup: ${SETUP_PATH} from ${loaded.ref} at ${loaded.commit}`,
  ];
  const { profiles, failures } = profilesInUse(loaded.setup, place);
  const defaultName = loaded.setup.default[place];
  for (const { name, profile, steps } of profiles) {
    const details = [`provider ${profile.provider}`, `model ${profile.model}`];
    if (profile.effort !== null) details.push(`effort ${profile.effort}`);
    const title = name === defaultName ? "Default profile" : "Profile";
    lines.push(`${title}: ${name} (${details.join(", ")})`);
    lines.push(`Steps: ${steps.join(", ")}`);
    lines.push(`Account: ${formatAccount(profile.account)}`);
    const launcher = lookup(launchers, profile.provider);
    const failure =
      launcher === undefined
        ? launcherFailure(launchers, name, profile.provider)
        : (startFailure(
            launcher,
            profile.provider,
            profile.account,
            place,
            env,
            platform,
          ) ?? commandFailure(launcher.command, env, platform));
    if (launcher !== undefined && failure === null) {
      lines.push(
        `Can start without a human: yes, ${confirmation(profile.provider, profile.account, launcher.command)}`,
      );
      continue;
    }
    lines.push("Can start without a human: no");
    if (failure !== null && !failures.includes(failure)) failures.push(failure);
  }
  return { place, lines, failures };
}

const BIOME_EXCLUSIONS: readonly string[] = [
  ".winch",
  ".winch/**",
  "**/.winch",
  "**/.winch/**",
].flatMap((pattern) => [`!${pattern}`, `!!${pattern}`]);

/** Whether the text is a Biome configuration whose `files.includes` leaves `.winch/` out. */
function biomeLeavesWinchOut(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const files = (parsed as { files?: unknown }).files;
  if (typeof files !== "object" || files === null) return false;
  const includes = (files as { includes?: unknown }).includes;
  return (
    Array.isArray(includes) &&
    includes.some(
      (entry) => typeof entry === "string" && BIOME_EXCLUSIONS.includes(entry),
    )
  );
}

/**
 * The warnings for the configuration of formatters at the root of the commit the setup was read
 * from, never the working tree: one line each, for stdout. A check may run such a tool over the
 * files winch writes under `.winch/`. Only Biome so far: `biome.json`, else `biome.jsonc`. A file
 * that is not regular or that `JSON.parse` cannot read counts as not leaving `.winch/` out. A git
 * error is thrown as it is by `fileAt()`.
 */
export function formatterWarnings(
  repoDir: string,
  loaded: LoadedSetup,
  env?: Env,
): string[] {
  for (const name of ["biome.json", "biome.jsonc"]) {
    const entry = fileAt(repoDir, loaded.commit, name, env);
    if (entry.kind === "absent") continue;
    if (
      entry.kind === "file" &&
      biomeLeavesWinchOut(entry.content.toString("utf8"))
    ) {
      return [];
    }
    return [
      `Warning: winch finds no "!.winch" in files.includes of ${name} on ${loaded.ref} at ${loaded.commit}; a check that runs Biome reaches the files winch writes under .winch/ and can stop a step`,
    ];
  }
  return [];
}

/**
 * Why the profile's account cannot start with its launch adapter in the place, or null when it
 * can: first what the adapter never starts, then what the place and the environment allow.
 * `winch check` and `winch step` both ask this, so they refuse with the same reason.
 */
export function startFailure(
  launcher: LaunchAdapter,
  provider: string,
  account: Account,
  place: Place,
  env: Env,
  platform: NodeJS.Platform,
): string | null {
  return (
    launcher.accountRefusal(account) ??
    accountFailure(provider, account, place, env, platform)
  );
}

/** Why the account cannot start in the place, or null when it can. Never reads a secret's value. */
export function accountFailure(
  provider: string,
  account: Account,
  place: Place,
  env: Env,
  platform: NodeJS.Platform,
): string | null {
  if (account.kind === "secret") {
    if (tokenVariable(account.name) !== undefined) {
      return `${account.name} holds winch's own GitHub token; an agent never gets it`;
    }
    return isSet(lookup(env, account.name))
      ? null
      : `the environment variable ${account.name} is not set or is empty`;
  }
  if (place === "ci") {
    return "a subscription account cannot start on CI; use a secret:NAME account there";
  }
  const command = lookup(PROVIDER_COMMANDS, provider);
  if (command === undefined) {
    return `provider ${provider} has no local command for a subscription account`;
  }
  return findOnPath(command, env, platform) === null
    ? `the command ${command} for provider ${provider} is not on PATH`
    : null;
}

function confirmation(
  provider: string,
  account: Account,
  command: string,
): string {
  const found = [
    account.kind === "secret"
      ? `${account.name} is set`
      : `${lookup(PROVIDER_COMMANDS, provider)} is on PATH`,
  ];
  const onPath = `${command} is on PATH`;
  if (!found.includes(onPath)) found.push(onPath);
  return found.join(" and ");
}

/** The reason `winch step` fails with when the command an adapter starts is not on PATH. */
export function notOnPath(command: string): string {
  return `${command} is not on PATH`;
}

/** Why the command an adapter starts cannot be found on the PATH in env, or null. */
export function commandFailure(
  command: string,
  env: Env,
  platform: NodeJS.Platform,
): string | null {
  return findOnPath(command, env, platform) === null
    ? notOnPath(command)
    : null;
}

/** The full path of an executable command found on the PATH in env, or null. */
export function findOnPath(
  command: string,
  env: Env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const extensions =
    platform === "win32"
      ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")]
      : [""];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = join(dir, command + extension);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}
