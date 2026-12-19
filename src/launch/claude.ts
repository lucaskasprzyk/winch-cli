import { spawn } from "node:child_process";
import { findOnPath, lookup, notOnPath } from "../check.ts";
import type { Env } from "../git.ts";
import { tokenVariable } from "../github/client.ts";
import type { TokenUsage } from "../metrics.ts";
import type { Account } from "../setup.ts";
import type { LaunchAdapter, LaunchRequest, LaunchResult } from "./contract.ts";

// What the agent needs to run, find its login and reach the API through a proxy. Anything
// else, a tracker token above all, stays with winch: publishing is winch's job. Of the
// variables that choose where Claude Code sends requests and with which credential, only
// CLAUDE_CONFIG_DIR is here: it only says where the login and the state live, which a
// subscription needs; a credential variable the route sets takes precedence over that login,
// and --restricted ignores the settings files there.
export const PASSED_THROUGH: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TERM",
  "TMPDIR",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "CLAUDE_CONFIG_DIR",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SystemRoot",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "PATHEXT",
  "ComSpec",
  "TEMP",
  "TMP",
];
export const PASSED_THROUGH_PREFIXES: readonly string[] = ["LC_"];

/** The variables Claude Code authenticates with; a secret under another name becomes the first. */
export const AUTH_VARIABLES = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
] as const;

/** The prefix of every variable winch itself hands to the agent. */
export const WINCH_VARIABLE_PREFIX = "WINCH_";

/** An account's secret: the variable it was read from, and its value, which is never looked at. */
export interface Secret {
  name: string;
  value: string;
}

/**
 * Where the agent's requests go and which credential they carry: the only thing in which the
 * adapters for `claude` and `openrouter` differ.
 */
export interface ClaudeRoute {
  /** Why the route never starts the account, wherever it runs, or null. Reads no secret. */
  accountRefusal(account: Account): string | null;
  /**
   * The variables that choose the API and its credential, from the account's secret (null for
   * a subscription). They are set after everything else, so neither winch's environment nor
   * `vars` can change them.
   */
  credentials(secret: Secret | null): Record<string, string>;
}

/**
 * Claude Code against Anthropic's API. A subscription gets no credential variable, so a key
 * that happens to be set cannot move the run onto API billing.
 */
export const ANTHROPIC_ROUTE: ClaudeRoute = {
  accountRefusal: () => null,
  credentials(secret) {
    if (secret === null) return {};
    const target = (AUTH_VARIABLES as readonly string[]).includes(secret.name)
      ? secret.name
      : AUTH_VARIABLES[0];
    return { [target]: secret.value };
  },
};

/** Fixed in the code: no environment, setup or variable can send the key anywhere else. */
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api";

export const OPENROUTER_SUBSCRIPTION_REFUSAL =
  "Claude Code through OpenRouter takes only a secret:NAME account that holds an OpenRouter key, never a subscription";

/**
 * Claude Code against OpenRouter's Anthropic-compatible API. The key goes as a bearer token
 * whatever the account's variable is called; the empty `ANTHROPIC_API_KEY` keeps an Anthropic
 * key from being sent alongside it.
 */
export const OPENROUTER_ROUTE: ClaudeRoute = {
  accountRefusal: (account) =>
    account.kind === "subscription" ? OPENROUTER_SUBSCRIPTION_REFUSAL : null,
  credentials(secret) {
    if (secret === null) throw new Error(OPENROUTER_SUBSCRIPTION_REFUSAL);
    return {
      ANTHROPIC_BASE_URL: OPENROUTER_BASE_URL,
      ANTHROPIC_AUTH_TOKEN: secret.value,
      ANTHROPIC_API_KEY: "",
    };
  },
};

// acceptEdits lets the agent write files inside its working directories without a person;
// with prompts answered by nobody, anything else that would ask is refused instead of waiting
// for an answer that never comes.
export const PERMISSION_MODE = "acceptEdits";

/** The tools of `files`: reading, searching and writing files, no command runner, no network. */
export const FILE_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write"] as const;

/** The tool of `shell`, given only together with a permission rule for each command. */
export const SHELL_TOOL = "Bash";

// Characters that mean something in the syntax of a permission rule or of a list of rules: a
// parenthesis ends or opens the rule, a comma separates two rules in one value, `*` is a
// wildcard. A rule holding one could allow more than the command, or another command, so the
// command gets none. A backslash is refused as a precaution: whether Claude Code reads it as
// an escape was not measured.
const RULE_SYNTAX = new Set(["(", ")", ",", "*", "\\"]);

/** A control character or a line break, which may end a rule's value as a comma does. */
function controlOrBreak(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

// --restricted ignores the user, project and local settings files, so neither the item's
// working tree (.claude/settings.json on its branch) nor the machine's user settings can widen
// what the agent may do; it also keeps the file tools inside the working directories and
// leaves writes to settings and git files to a person, who is never asked here.
// --strict-mcp-config without --mcp-config starts no MCP server.
export const LOCKDOWN = ["--restricted", "--strict-mcp-config"] as const;

const STDERR_TAIL = 4000;

export interface ClaudeLauncherOptions {
  /** Where the agent's requests go; Anthropic's API by default. */
  route?: ClaudeRoute;
  /** The command to start; `claude` by default. */
  command?: string;
}

/**
 * Claude Code in headless mode: `claude -p` with JSON output. The adapters for `claude` and
 * `openrouter` are this class with another route, so both start the same process with the same
 * arguments and lockdown and read the same result.
 */
export class ClaudeLauncher implements LaunchAdapter {
  readonly command: string;
  readonly #route: ClaudeRoute;

  constructor(options: ClaudeLauncherOptions = {}) {
    this.command = options.command ?? "claude";
    this.#route = options.route ?? ANTHROPIC_ROUTE;
  }

  accountRefusal(account: Account): string | null {
    return this.#route.accountRefusal(account);
  }

  commandRefusal(command: string): string | null {
    return commandRefusal(command);
  }

  async launch(request: LaunchRequest): Promise<LaunchResult> {
    const command = findOnPath(this.command, request.env);
    // Arguments or an environment that cannot be built are a refusal: no process is started.
    let args: string[] = [];
    let env: Record<string, string> | null = null;
    let launchError: string | null = null;
    try {
      args = claudeArgs(request);
      env = agentEnv(
        request.env,
        request.profile.account,
        request.vars,
        this.#route,
      );
    } catch (error) {
      launchError = (error as Error).message;
    }
    if (launchError === null && command === null) {
      launchError = notOnPath(this.command);
    }
    const base = {
      command,
      args,
      envNames: env === null ? [] : Object.keys(env).sort(),
      launchError,
      exitCode: null,
      signal: null,
      reportedError: null,
      tokens: null,
      reportedCostUsd: null,
      stderrTail: "",
      interrupted: false,
    };
    if (request.abort?.aborted) {
      return { ...base, launchError: null, interrupted: true };
    }
    if (env === null || command === null) return base;
    const run = await runProcess(
      command,
      args,
      request.cwd,
      env,
      request.abort,
    );
    if (run.error !== null) return { ...base, launchError: run.error };
    const reported = parseResult(run.stdout);
    return {
      ...base,
      interrupted: run.interrupted,
      launchError: null,
      exitCode: run.code,
      signal: run.signal,
      reportedError: reported.error,
      tokens: reported.tokens,
      reportedCostUsd: reported.costUsd,
      stderrTail: run.stderr.slice(-STDERR_TAIL),
    };
  }
}

export function claudeArgs(request: LaunchRequest): string[] {
  const { model, effort } = request.profile;
  return [
    "-p",
    request.prompt,
    "--output-format",
    "json",
    "--model",
    model,
    ...(effort === null ? [] : ["--effort", effort]),
    "--permission-mode",
    PERMISSION_MODE,
    "--permission-prompts",
    "none",
    ...LOCKDOWN,
    "--tools",
    claudeTools(request).join(","),
    // One rule for each value: a value Claude Code would split into several rules never forms.
    ...permissionRules(request).flatMap((rule) => ["--allowedTools", rule]),
    // Variadic, so it comes last.
    ...(request.readDirs.length === 0
      ? []
      : ["--add-dir", ...request.readDirs]),
  ];
}

/** Claude Code's names for the request's tools; throws for a shell without a command or the reverse. */
export function claudeTools(request: LaunchRequest): string[] {
  const shell = request.tools.includes("shell");
  if (shell && request.commands.length === 0) {
    throw new Error(
      "a shell is given only with a command the agent may run: without one it would run only what needs no approval",
    );
  }
  if (!shell && request.commands.length > 0) {
    throw new Error("commands the agent may run need the tool shell");
  }
  return [
    ...(request.tools.includes("files") ? FILE_TOOLS : []),
    ...(shell ? [SHELL_TOOL] : []),
  ];
}

/**
 * One rule in the exact form `Bash(<command>)` for each command: it lets that command run as
 * written and refuses it with arguments added, which the form `Bash(<command>:*)` would let
 * through (measured, issue #42). Throws for a command no rule can carry.
 */
export function permissionRules(request: LaunchRequest): string[] {
  return [...new Set(request.commands)].map((command) => {
    const refusal = commandRefusal(command);
    if (refusal !== null) {
      throw new Error(
        `no permission rule can carry the command ${JSON.stringify(command)}: ${refusal}`,
      );
    }
    return `${SHELL_TOOL}(${command})`;
  });
}

/** Why `Bash(<command>)` would not hold exactly this command, or null when it would. */
export function commandRefusal(command: string): string | null {
  if (command.trim() === "") return "it is empty";
  // `:*` at the end of a rule lets any arguments through; a rule one character short of it is
  // refused rather than measured.
  if (command.trimEnd().endsWith(":")) {
    return 'it ends in ":", which a permission rule of Claude Code reads as syntax';
  }
  for (const char of command) {
    if (RULE_SYNTAX.has(char)) {
      return `it holds ${JSON.stringify(char)}, which a permission rule of Claude Code reads as syntax`;
    }
    if (controlOrBreak(char)) {
      const code = (char.codePointAt(0) ?? 0).toString(16).toUpperCase();
      return `it holds the control character or line break U+${code.padStart(4, "0")}, which may end a permission rule of Claude Code`;
    }
  }
  return null;
}

/**
 * The environment of the agent, built in this order: the passed-through variables, without the
 * account's own variable; winch's `WINCH_*` variables; last the route's credential variables,
 * which nothing before them can change. The secret is copied, never looked at.
 */
export function agentEnv(
  env: Env,
  account: Account,
  vars: Record<string, string>,
  route: ClaudeRoute,
): Record<string, string> {
  const refusal = route.accountRefusal(account);
  if (refusal !== null) throw new Error(refusal);
  const secret = account.kind === "secret" ? secretOf(env, account.name) : null;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      PASSED_THROUGH.includes(name) ||
      PASSED_THROUGH_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      result[name] = value;
    }
  }
  // The secret's value reaches the agent only where the route puts it below, never through
  // this layer; under the account's own name only when the route puts it under that name.
  if (secret !== null) delete result[secret.name];
  for (const [name, value] of Object.entries(vars)) {
    if (!name.startsWith(WINCH_VARIABLE_PREFIX)) {
      throw new Error(
        `winch hands the agent only ${WINCH_VARIABLE_PREFIX}* variables, not ${name}`,
      );
    }
    result[name] = value;
  }
  return { ...result, ...route.credentials(secret) };
}

function secretOf(env: Env, name: string): Secret {
  if (tokenVariable(name) !== undefined) {
    throw new Error(
      `${name} holds winch's own GitHub token; an agent never gets it`,
    );
  }
  const value = lookup(env, name);
  if (value === undefined || value === "") {
    throw new Error(`the environment variable ${name} is not set or is empty`);
  }
  return { name, value };
}

interface Reported {
  error: string | null;
  tokens: TokenUsage | null;
  costUsd: number | null;
}

/** Reads the single result object of `--output-format json`; what is missing stays null. */
export function parseResult(stdout: string): Reported {
  const data = lastJsonObject(stdout);
  if (data === null) {
    return { error: null, tokens: null, costUsd: null };
  }
  const failed =
    data.is_error === true ||
    (typeof data.subtype === "string" && data.subtype !== "success");
  const usage = data.usage;
  const tokens =
    typeof usage === "object" && usage !== null && !Array.isArray(usage)
      ? tokensFrom(usage as Record<string, unknown>)
      : null;
  const cost = data.total_cost_usd;
  return {
    error: failed
      ? typeof data.subtype === "string"
        ? data.subtype
        : "error"
      : null,
    tokens,
    costUsd:
      typeof cost === "number" && Number.isFinite(cost) && cost >= 0
        ? cost
        : null,
  };
}

function tokensFrom(usage: Record<string, unknown>): TokenUsage {
  return {
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
  };
}

function count(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : null;
}

function lastJsonObject(text: string): Record<string, unknown> | null {
  const candidates = [text.trim(), ...text.trim().split("\n").reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const value: unknown = JSON.parse(candidate);
      if (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
      ) {
        return value as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

interface ProcessRun {
  /** The run was stopped through the abort signal. */
  interrupted: boolean;
  error: string | null;
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

/** How long the agent's processes get to end after SIGTERM before they are killed. */
export const STOP_GRACE_MS = 5000;

function runProcess(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  abort: AbortSignal | undefined,
): Promise<ProcessRun> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let interrupted = false;
    let killTimer: NodeJS.Timeout | undefined;
    // Its own process group, so stopping it reaches everything the agent started.
    const group = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: group,
    });
    const signalAll = (signal: NodeJS.Signals) => {
      try {
        if (group && child.pid !== undefined) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {}
    };
    const stop = () => {
      interrupted = true;
      signalAll("SIGTERM");
      killTimer = setTimeout(() => signalAll("SIGKILL"), STOP_GRACE_MS);
      killTimer.unref();
    };
    abort?.addEventListener("abort", stop, { once: true });
    const finish = (run: Omit<ProcessRun, "interrupted">) => {
      if (settled) return;
      settled = true;
      abort?.removeEventListener("abort", stop);
      clearTimeout(killTimer);
      resolve({ ...run, interrupted });
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.on("error", (error) => {
      finish({
        error: error.message,
        code: null,
        signal: null,
        stdout,
        stderr,
      });
    });
    // Whatever the agent started ends with it, however it ended: a process left behind could
    // still change the artifact after winch has checked it, or hold its output open.
    child.on("exit", () => signalAll("SIGKILL"));
    child.on("close", (code, signal) => {
      finish({ error: null, code, signal, stdout, stderr });
    });
  });
}
