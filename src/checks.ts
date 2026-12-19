import { spawn } from "node:child_process";
import type { Env } from "./git.ts";
import { TOKEN_VARIABLES } from "./github/client.ts";
import type { Setup } from "./setup.ts";

// The checks run code the agent wrote, so they get an environment of their own, built from
// this list, as git's and the agent's are. Each name is here for a reason:
// - PATH: to find the repository's tools.
// - HOME, USER, LOGNAME: tools read their configuration and caches from the home directory, and
//   some ask who runs them.
// - LANG, LANGUAGE, LC_*, TZ: the locale and the time zone, which output and tests depend on.
// - TMPDIR, TMP, TEMP: where tools put temporary files.
// - XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME, XDG_STATE_HOME: where tools that follow the
//   XDG layout keep configuration, caches and data, if not in their default places.
// - SSL_CERT_FILE, SSL_CERT_DIR, NODE_EXTRA_CA_CERTS: the certificates a machine trusts; public
//   certificates, never a key.
// - CI: test runners decide from it whether they may wait for input or watch files, so the
//   checks behave as they do where winch runs.
// Left out on purpose: the tracker's token and every provider key, SSH_AUTH_SOCK (the agent
// that holds the keys winch's pushes use), the proxy variables (a proxy URL may carry a
// password, which git sends for winch's pushes), XDG_RUNTIME_DIR (where key agents keep their
// sockets) and every GIT_* variable (one can name a program that hands out credentials).
export const CHECKS_PASSED: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "CI",
];
export const CHECKS_PASSED_PREFIXES: readonly string[] = ["LC_"];

/** How much of each command's output is kept, from its end: where a test run says what failed. */
export const OUTPUT_KEPT = 64 * 1024;

/** How long a command's processes get to end after SIGTERM, once its time is up. */
export const CHECK_GRACE_MS = 2000;

/**
 * The environment of the checks: the variables of the list, without any variable winch reads a
 * credential from, the accounts of every profile of the setup included, whatever its name.
 */
export function checksEnv(env: Env, setup: Setup): Record<string, string> {
  const credentials = new Set<string>();
  for (const profile of setup.profiles.values()) {
    if (profile.account.kind === "secret") {
      credentials.add(profile.account.name.toUpperCase());
    }
  }
  return passedEnv(env, credentials);
}

/**
 * The variables of the list, without the tracker's token variables and the names in `dropped`
 * (upper case): the environment of the checks, and of the runs a reviewer asks for (#75), which
 * have no setup.
 */
export function passedEnv(
  env: Env,
  dropped: ReadonlySet<string> = new Set(),
): Record<string, string> {
  const credentials = new Set<string>([
    ...TOKEN_VARIABLES.map((name) => name.toUpperCase()),
    ...dropped,
  ]);
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || credentials.has(name.toUpperCase())) continue;
    if (
      CHECKS_PASSED.includes(name) ||
      CHECKS_PASSED_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      result[name] = value;
    }
  }
  return result;
}

/** How one command of the checks ended. */
export interface CheckRun {
  command: string;
  /** The exit code; null when a signal or the time limit ended it. */
  exitCode: number | null;
  signal: string | null;
  /** The command ran out of its time and was stopped. */
  timedOut: boolean;
  /** Could not be started at all. */
  startError: string | null;
  ms: number;
  /** The end of its stdout and stderr together, as they arrived. */
  output: Buffer;
  /** How many bytes of output were not kept. */
  dropped: number;
}

export interface ChecksResult {
  green: boolean;
  /** Stopped by a signal to winch; the attempt is interrupted, not red. */
  interrupted: boolean;
  runs: CheckRun[];
  /** The commands not run because an earlier one was red. */
  notRun: string[];
}

export interface ChecksRequest {
  commands: readonly string[];
  cwd: string;
  env: Record<string, string>;
  limitMs: number;
  /** How much of each command's output is kept, from its end; `OUTPUT_KEPT` when left out. */
  kept?: number;
  abort?: AbortSignal;
  /** Told after each command, for stdout. */
  onRun?: (run: CheckRun) => void;
}

/**
 * Runs the commands in order, each through `/bin/sh -c` in the repository root, in a process
 * group of its own, until one is red. A command is green when it exits 0 within the limit; at
 * the limit its whole group gets SIGTERM and, after a grace, SIGKILL. However a command ends,
 * what it started in its group is killed, so nothing it left behind goes on changing the tree.
 */
export async function runChecks(request: ChecksRequest): Promise<ChecksResult> {
  const runs: CheckRun[] = [];
  for (const [index, command] of request.commands.entries()) {
    if (request.abort?.aborted) {
      return { green: false, interrupted: true, runs, notRun: [] };
    }
    const run = await runOne(command, request);
    runs.push(run);
    request.onRun?.(run);
    if (request.abort?.aborted) {
      return { green: false, interrupted: true, runs, notRun: [] };
    }
    if (!passed(run)) {
      return {
        green: false,
        interrupted: false,
        runs,
        notRun: request.commands.slice(index + 1),
      };
    }
  }
  return { green: true, interrupted: false, runs, notRun: [] };
}

export function passed(run: CheckRun): boolean {
  return run.startError === null && !run.timedOut && run.exitCode === 0;
}

function runOne(command: string, request: ChecksRequest): Promise<CheckRun> {
  const started = Date.now();
  return new Promise((resolve) => {
    let kept = Buffer.alloc(0);
    let dropped = 0;
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const keep = request.kept ?? OUTPUT_KEPT;
    const take = (chunk: Buffer) => {
      kept = Buffer.concat([kept, chunk]);
      if (kept.length > keep) {
        dropped += kept.length - keep;
        kept = kept.subarray(kept.length - keep);
      }
    };
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: request.cwd,
      env: request.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const signalAll = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {}
    };
    const stop = () => {
      signalAll("SIGTERM");
      const kill = setTimeout(() => signalAll("SIGKILL"), CHECK_GRACE_MS);
      kill.unref();
      timers.push(kill);
    };
    const limit = setTimeout(() => {
      timedOut = true;
      stop();
    }, request.limitMs);
    timers.push(limit);
    request.abort?.addEventListener("abort", stop, { once: true });
    const finish = (
      run: Omit<CheckRun, "command" | "ms" | "output" | "dropped" | "timedOut">,
    ) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      request.abort?.removeEventListener("abort", stop);
      resolve({
        ...run,
        command,
        timedOut,
        ms: Date.now() - started,
        output: kept,
        dropped,
      });
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => {
      finish({ exitCode: null, signal: null, startError: error.message });
    });
    child.on("exit", (code, signal) => {
      signalAll("SIGKILL");
      // A process that left the group may still hold the pipes open; the command has ended.
      const late = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ exitCode: code, signal, startError: null });
      }, 1000);
      late.unref();
      timers.push(late);
    });
    child.on("close", (code, signal) => {
      finish({ exitCode: code, signal, startError: null });
    });
  });
}

/**
 * The output of a command that was kept, as text. When its start was not, the first word of what
 * is left goes too: it may be the end of a path whose start is gone, which the replacement of the
 * machine's paths would not know (#95).
 */
export function keptOutput(run: CheckRun): { text: string; dropped: number } {
  let start = 0;
  if (run.dropped > 0) {
    // Byte for byte: the cut may stand inside a character.
    start = run.output.toString("latin1").search(/[ \t\r\n\f\v"'`]/);
    if (start === -1) start = run.output.length;
  }
  return {
    text: run.output.subarray(start).toString("utf8"),
    dropped: run.dropped + start,
  };
}

/** What a run of the checks says, as `checks.txt` holds it for the next attempt. */
export function checksText(
  result: ChecksResult,
  about: string,
  limitSeconds: number,
  changed: readonly string[] = [],
): string {
  const lines = [
    `winch ran the checks ${about}; they were red.`,
    "Each command ran through /bin/sh -c in the repository root; its output (stdout and stderr together) is kept from its end, up to 64 KiB.",
    "",
  ];
  if (changed.length > 0) {
    lines.push(
      "The checks may only read, and they changed these paths, which are not ignored; winch put them back:",
      ...changed.map((path) => `  ${JSON.stringify(path)}`),
      "",
    );
  }
  for (const run of result.runs) {
    lines.push(`$ ${run.command}`, `${verdict(run, limitSeconds)}`);
    const { text: output, dropped } = keptOutput(run);
    if (dropped > 0) {
      lines.push(`[${dropped} earlier bytes of output were not kept]`);
    }
    if (output !== "") lines.push(output.replace(/\n$/, ""));
    lines.push("");
  }
  for (const command of result.notRun) {
    lines.push(`$ ${command}`, "not run: an earlier command was red", "");
  }
  return lines.join("\n");
}

/** One line on how a command ended. */
export function verdict(run: CheckRun, limitSeconds: number): string {
  const time = `${(run.ms / 1000).toFixed(1)} s`;
  if (run.startError !== null) return `red: not started: ${run.startError}`;
  if (run.timedOut) {
    return `red: stopped after ${time}, when its time limit of ${limitSeconds} s (limits.check-seconds) ran out`;
  }
  if (run.exitCode === 0) return `green: exit 0 after ${time}`;
  return run.exitCode === null
    ? `red: ended by ${run.signal ?? "a signal"} after ${time}`
    : `red: exit ${run.exitCode} after ${time}`;
}
