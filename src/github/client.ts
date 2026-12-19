// What the GitHub tracker adapter and the GitHub pull request adapter share: the token, the
// API address it may go to, requests that follow no redirect, and the check that an API URL in
// an answer names an object of this repository on this API.

export const TOKEN_VARIABLES = ["GITHUB_TOKEN", "GH_TOKEN"] as const;

/**
 * The token variable `name` is, compared without case as Windows reads variable names, or
 * undefined. An account may never name one: its value is handed to the agent.
 */
export function tokenVariable(name: string): string | undefined {
  return TOKEN_VARIABLES.find(
    (variable) => variable.toUpperCase() === name.toUpperCase(),
  );
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type ErrorKind = "not-found" | "invalid" | "failed";

/** Builds the error an adapter raises, so each adapter keeps its own error type. */
export type ErrorFactory = (kind: ErrorKind, message: string) => Error;

export interface GitHubClientOptions {
  /** Where the token is read from. */
  env: Record<string, string | undefined>;
  fetch?: FetchLike;
  apiUrl?: string;
  error: ErrorFactory;
}

export interface Answer {
  status: number;
  data: unknown;
  /** The `Location` header of the answer, when it has one. */
  location: string | null;
}

const GITHUB_COM_API = "https://api.github.com";

export class GitHubClient {
  readonly apiUrl: string;
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #error: ErrorFactory;

  constructor(options: GitHubClientOptions) {
    this.#error = options.error;
    this.#token = tokenFrom(options.env, options.error);
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.apiUrl = tokenTarget(options.apiUrl ?? GITHUB_COM_API, options.error);
  }

  error(kind: ErrorKind, message: string): Error {
    return this.#error(kind, message);
  }

  async call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const answer = await this.send(method, path, body);
    this.check(method, path, answer);
    return answer.data as T;
  }

  /**
   * A GraphQL request to `https://api.github.com/graphql`, GitHub.com's endpoint (docs.github.com,
   * "Forming calls with GraphQL"). GitHub Enterprise Server keeps REST at
   * `http(s)://HOSTNAME/api/v3` and GraphQL at `http(s)://HOSTNAME/api/graphql` (the same pages
   * for Enterprise Server), so `<api>/graphql` is wrong there; any other API address is refused,
   * with nothing sent, until Enterprise Server is supported. The one exception is a loopback API
   * address over plain http (`tokenTarget()` accepts it, the fake GitHub of the tests is there):
   * it gets `POST <api>/graphql`. An answer that names any error
   * fails, whatever its status: part of a mutation may not have been done, and the caller must
   * not read the rest as done.
   */
  async graphql<T = unknown>(
    operation: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    if (this.apiUrl !== GITHUB_COM_API && !isLoopbackHttp(this.apiUrl)) {
      throw this.#error(
        "invalid",
        `${operation} needs GitHub's GraphQL API, which winch reaches only on ${GITHUB_COM_API} (or a loopback address), not on ${this.apiUrl}`,
      );
    }
    const answer = await this.send("POST", "/graphql", { query, variables });
    this.check("POST", `/graphql (${operation})`, answer);
    const data = answer.data as { data?: unknown; errors?: unknown } | null;
    const errors = data?.errors;
    if (errors !== undefined && errors !== null) {
      const messages = Array.isArray(errors)
        ? errors.map((error) => messageOf(error) ?? "no message").join("; ")
        : "no list of errors";
      throw this.#error(
        "failed",
        `GitHub answered ${operation} with errors: ${messages}`,
      );
    }
    if (typeof data?.data !== "object" || data.data === null) {
      throw this.#error("failed", `GitHub answered ${operation} with no data`);
    }
    return data.data as T;
  }

  /**
   * Every element of a REST list, page by page until a page holds fewer than `pageSize`.
   */
  async list<T = unknown>(path: string, pageSize = 100): Promise<T[]> {
    const all: T[] = [];
    const separator = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page += 1) {
      const pagePath = `${path}${separator}per_page=${pageSize}&page=${page}`;
      const items = await this.call<unknown>("GET", pagePath);
      if (!Array.isArray(items)) {
        throw this.#error(
          "failed",
          `GitHub's answer to GET ${pagePath} is not a list`,
        );
      }
      all.push(...(items as T[]));
      if (items.length < pageSize) return all;
    }
  }

  /**
   * The bytes at `url`, an https address GitHub gave in a `Location` header (a log's download):
   * fetched without the token, which belongs to the API only, and without following a redirect.
   */
  async download(url: string, what: string): Promise<Buffer> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw this.#error("failed", `GitHub's link to ${what} is not a URL`);
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      throw this.#error(
        "failed",
        `GitHub's link to ${what} is not a plain https address (${parsed.protocol}//${parsed.host})`,
      );
    }
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        headers: { "user-agent": "winch" },
        redirect: "manual",
      });
    } catch (error) {
      throw this.#error(
        "failed",
        `the download of ${what} from ${parsed.host} failed: ${(error as Error).message}`,
      );
    }
    if (response.status !== 200) {
      throw this.#error(
        "failed",
        `${parsed.host} answered ${response.status} to the download of ${what}`,
      );
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async send(method: string, path: string, body?: unknown): Promise<Answer> {
    const request = (): Promise<Response> =>
      this.#fetch(`${this.apiUrl}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.#token}`,
          "content-type": "application/json",
          "user-agent": "winch",
          "x-github-api-version": "2022-11-28",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // A followed redirect would answer for another object or repository than the one asked.
        redirect: "manual",
      });
    let response: Response;
    try {
      try {
        response = await request();
      } catch (first) {
        // A connection GitHub closed while a blocking git command ran fails the next request
        // (#157). A read changes nothing, so it is tried once more; a write may have arrived.
        if (method !== "GET") throw first;
        response = await request();
      }
    } catch (error) {
      throw this.#error(
        "failed",
        `${method} ${path} did not reach GitHub: ${reasonOf(error)}`,
      );
    }
    const text = await response.text();
    let data: unknown = null;
    if (text !== "") {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return {
      status: response.status,
      data,
      location: response.headers.get("location"),
    };
  }

  check(method: string, path: string, answer: Answer): void {
    if (answer.status >= 200 && answer.status < 300) return;
    if (answer.status >= 300 && answer.status < 400) {
      const where =
        answer.location === null ? "" : ` to ${answer.location.slice(0, 300)}`;
      throw this.#error(
        "not-found",
        `GitHub answered ${answer.status} to ${method} ${path}: it moved${where}, as after a transfer or a repository rename, and winch follows no redirect`,
      );
    }
    const detail = messageOf(answer.data) ?? "no message";
    throw this.#error(
      answer.status === 404 ? "not-found" : "failed",
      `GitHub answered ${answer.status} to ${method} ${path}: ${detail}`,
    );
  }

  /**
   * The number in the API URL of an issue or pull request of `owner/repo` on this API; null
   * for any other URL, also one on another host. One trailing slash names the same object.
   */
  numberAt(
    url: unknown,
    owner: string,
    repo: string,
    kind: "issues" | "pulls",
  ): number | null {
    if (typeof url !== "string") return null;
    let parsed: URL;
    let base: URL;
    try {
      parsed = new URL(url);
      base = new URL(this.apiUrl);
    } catch {
      return null;
    }
    if (
      parsed.origin !== base.origin ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }
    const prefix = base.pathname.replace(/\/$/, "");
    if (!parsed.pathname.startsWith(`${prefix}/`)) return null;
    const match = /^\/repos\/([^/]+)\/([^/]+)\/(issues|pulls)\/(\d+)\/?$/.exec(
      parsed.pathname.slice(prefix.length),
    );
    if (
      match?.[1]?.toLowerCase() !== owner.toLowerCase() ||
      match[2]?.toLowerCase() !== repo.toLowerCase() ||
      match[3] !== kind
    ) {
      return null;
    }
    return Number(match[4]);
  }
}

export function messageOf(data: unknown): string | undefined {
  if (typeof data === "object" && data !== null && "message" in data) {
    const message = (data as { message: unknown }).message;
    if (typeof message === "string") return message;
  }
  return undefined;
}

/** What a thrown `fetch` error says, with its cause: the cause's `code`, else its message. */
function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause === undefined || cause === null) return message;
  const code = (cause as { code?: unknown }).code;
  if (typeof code === "string" && code !== "") return `${message} (${code})`;
  const detail = cause instanceof Error ? cause.message : String(cause);
  return detail === "" ? message : `${message} (${detail})`;
}

const LOOPBACK_HOSTS = ["localhost", "[::1]"];

/** Whether `apiUrl` is plain http to this machine's loopback address: the one list of hosts. */
function isLoopbackHttp(apiUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    (LOOPBACK_HOSTS.includes(url.hostname) ||
      /^127(\.\d{1,3}){3}$/.test(url.hostname))
  );
}

/**
 * The API base the token is sent to: https, or plain http only to this machine's loopback
 * address, so a mistyped or planted address cannot carry the token in clear text.
 */
export function tokenTarget(
  apiUrl: string,
  error: ErrorFactory = (_kind, message) => new Error(message),
): string {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw error("invalid", "The GitHub API address is not a URL");
  }
  if (url.protocol !== "https:" && !isLoopbackHttp(apiUrl)) {
    throw error(
      "invalid",
      `The GitHub API address must use https (plain http only for a loopback host), got ${url.protocol}//${url.host}`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw error(
      "invalid",
      "The GitHub API address must not carry a user or password",
    );
  }
  return apiUrl.replace(/\/$/, "");
}

function tokenFrom(
  env: Record<string, string | undefined>,
  error: ErrorFactory,
): string {
  for (const name of TOKEN_VARIABLES) {
    const value = env[name];
    if (value !== undefined && value !== "") return value;
  }
  throw error(
    "invalid",
    `GitHub needs a token in ${TOKEN_VARIABLES.join(" or ")}`,
  );
}
