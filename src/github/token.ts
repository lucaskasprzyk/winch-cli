// How long the GitHub token of a run still lives: its known end, when one is given beside it, and
// the first refusal of a token that worked earlier in the run. winch reads the token once and gets
// no other (docs/setup.md, "The token and its end").

import { type FetchLike, messageOf, TOKEN_VARIABLES } from "./client.ts";

/** The end of the token, in the form GitHub gives an installation token's `expires_at`. */
export const TOKEN_END_VARIABLE = "WINCH_TOKEN_EXPIRES_AT";

/** The `stopped.reason` of a run whose token is running out or is not accepted any more. */
export const TOKEN_STOP = "token-end";

/**
 * What winch sets aside for one station, its checks included. A phase of 28 minutes was measured
 * (#94), so a token of one hour leaves 15 minutes in which a station can start; `winch-plan` cuts
 * the phases to fit.
 */
export const STATION_MINUTES = 45;

/**
 * What must be left of the token while a station runs: with less, winch stops the agent or the
 * checks, so the record, the comment and the label still fit (the job's end comes 2-3 s before the
 * token's, and the commit, push, comment and label took 16 s in one run).
 */
export const TOKEN_RESERVE_MINUTES = 5;

/** The variables the token comes from, for a message: never its value. */
export const TOKEN_NAMES = TOKEN_VARIABLES.join(" or ");

/**
 * The end given beside the token, or null without one. Throws for a value that is not a time in
 * the one form, an empty one included: a mistake in a workflow must not turn the check off. The
 * message leaves the value out, because what was put there by mistake may be the token.
 */
export function tokenEnd(env: Record<string, string | undefined>): Date | null {
  const value = env[TOKEN_END_VARIABLE];
  if (value === undefined) return null;
  const at = new Date(value);
  // Date also reads a fraction of a second and a longer year, and moves on a day the calendar
  // does not have, which the comparison finds.
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) ||
    Number.isNaN(at.getTime()) ||
    at.toISOString().replace(".000Z", "Z") !== value
  ) {
    throw new Error(
      `${TOKEN_END_VARIABLE} is set and is not a UTC time of the form YYYY-MM-DDTHH:MM:SSZ, as GitHub gives the expires_at of an installation token; correct it, or leave it out for a token without a known end`,
    );
  }
  return at;
}

/** The token of one run, watched through the one `fetch` both GitHub adapters use. */
export class TokenWatch {
  readonly end: Date | null;
  readonly #now: () => Date;
  readonly #fetch: FetchLike;
  #worked = false;
  #refusal: string | null = null;

  constructor(
    env: Record<string, string | undefined>,
    now: () => Date,
    inner: FetchLike = (url, init) => fetch(url, init),
  ) {
    this.end = tokenEnd(env);
    this.#now = now;
    this.#fetch = inner;
  }

  readonly fetch: FetchLike = async (url, init) => {
    const response = await this.#fetch(url, init);
    // A download from another host carries no token, so its answer says nothing about it.
    if (!new Headers(init.headers).has("authorization")) return response;
    if (response.ok) this.#worked = true;
    // Refused before it ever worked, the token was wrong from the start: the caller's error says so.
    if (response.status === 401 && this.#worked && this.#refusal === null) {
      const { pathname, search } = new URL(url);
      this.#refusal = `GitHub answered 401 to ${init.method ?? "GET"} ${pathname}${search}: ${await messageIn(response.clone())}`;
    }
    return response;
  };

  /** What GitHub said when it refused a token that had worked in this run; null until then. */
  get refusal(): string | null {
    return this.#refusal;
  }

  /** Whether the known end has passed. */
  get past(): boolean {
    return this.end !== null && this.#now() >= this.end;
  }

  /** Whether the token is of no use any more, as far as winch can tell. */
  get gone(): boolean {
    return this.#refusal !== null || this.past;
  }

  /** Whether less than the reserve is left of a known life, read through the run's clock. */
  get reserved(): boolean {
    return (
      this.end !== null &&
      this.end.getTime() - this.#now().getTime() <
        TOKEN_RESERVE_MINUTES * 60_000
    );
  }

  /** Whether less is left of a known life than a station may take. */
  get short(): boolean {
    return (
      this.end !== null &&
      this.end.getTime() - this.#now().getTime() < STATION_MINUTES * 60_000
    );
  }
}

async function messageIn(response: Response): Promise<string> {
  try {
    return messageOf(await response.json()) ?? "no message";
  } catch {
    return "no message";
  }
}
