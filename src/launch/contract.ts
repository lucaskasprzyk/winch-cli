// The only view of an agent provider the core of winch has. Each provider has one adapter
// that turns a launch request into a fresh agent process and reads back what it reported.

import type { Env } from "../git.ts";
import type { TokenUsage } from "../metrics.ts";
import type { Account, Profile } from "../setup.ts";

/**
 * The kinds of tool winch gives an agent; each adapter names them in its provider's terms.
 * `files` reads, searches and writes files in the working directories; `shell` runs commands,
 * and of those that need approval only the ones the request lists.
 */
export type AgentTool = "files" | "shell";

export interface LaunchRequest {
  /** The working directory of the agent: the root of the repository. */
  cwd: string;
  prompt: string;
  profile: Profile;
  /**
   * The kinds of tool the agent gets, from `attemptTools()`: the step's row of `STEP_RULES`,
   * without `shell` when no command is left.
   */
  tools: readonly AgentTool[];
  /**
   * The commands the agent may run, each exactly as written and with nothing added: the
   * setup's `checks` the adapter can carry. Empty without `shell`; never empty with it.
   */
  commands: readonly string[];
  /** Directories outside `cwd` the agent must be able to read, such as the skill's. */
  readDirs: string[];
  /**
   * Variables winch hands to the agent, on top of what the adapter passes through. Every name
   * starts with `WINCH_`; an adapter refuses any other name.
   */
  vars: Record<string, string>;
  /** The environment of winch. The adapter picks from it; the agent never gets all of it. */
  env: Env;
  /** Aborting stops the agent and every process it started. */
  abort?: AbortSignal;
}

export interface LaunchResult {
  /** The full path of the command that was started, or null when none was found. */
  command: string | null;
  args: string[];
  /** The names, never the values, of the variables the agent process received. */
  envNames: string[];
  /** Why the process could not be started; null when it started. */
  launchError: string | null;
  exitCode: number | null;
  signal: string | null;
  /** Set when the agent exited normally but reported that its run failed. */
  reportedError: string | null;
  /** Null when the agent reported no usage at all; a single count it left out is null too. */
  tokens: TokenUsage | null;
  reportedCostUsd: number | null;
  /** The end of the agent's stderr, for the person reading the failure. */
  stderrTail: string;
  /** The run was stopped through the request's abort signal; the attempt has no outcome. */
  interrupted: boolean;
}

export interface LaunchAdapter {
  /**
   * The command the adapter starts, looked up on the PATH of winch's environment when it
   * launches. `winch check` looks it up there too, so a missing command shows before any step.
   */
  readonly command: string;
  /**
   * Why this adapter never starts an agent with the account, wherever it runs, or null when the
   * account is of a kind it can use. It never reads a secret; `launch` refuses the same accounts.
   */
  accountRefusal(account: Account): string | null;
  /**
   * Why the adapter cannot let the agent run this command exactly as written and nothing
   * more, or null when it can. `launch` starts no agent for a request with such a command.
   */
  commandRefusal(command: string): string | null;
  launch(request: LaunchRequest): Promise<LaunchResult>;
}
