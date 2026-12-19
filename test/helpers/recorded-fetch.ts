import assert from "node:assert/strict";
import type { FetchLike } from "../../src/tracker/github.ts";

export interface RecordedExchange {
  request: {
    method: string;
    /** The path on the API; for a request to another host, its whole URL. */
    path: string;
    body?: unknown;
    /**
     * Checks the body instead of comparing it with `body`, for bodies that hold what changes
     * from run to run (attempt identifiers, times). It must throw when the body is wrong.
     */
    check?: (body: unknown) => void;
  };
  response: {
    status: number;
    body?: unknown;
    /** An answer that is not JSON, such as a log, as it is sent. */
    text?: string;
    headers?: Record<string, string>;
  };
}

export interface SentRequest {
  method: string;
  path: string;
  body: unknown;
  status: number;
  responseBody: unknown;
}

/**
 * Answers requests from a recording, in order. A request that differs from the next recorded
 * one in method, path or body fails, so a recording also pins every call the adapter makes.
 */
export class RecordedFetch {
  readonly sent: SentRequest[] = [];
  readonly #exchanges: RecordedExchange[];
  readonly #apiUrl: string;
  readonly #token: string;

  constructor(
    exchanges: RecordedExchange[],
    options: { apiUrl: string; token: string },
  ) {
    this.#exchanges = exchanges;
    this.#apiUrl = options.apiUrl;
    this.#token = options.token;
  }

  readonly fetch: FetchLike = async (url, init) => {
    const index = this.sent.length;
    const method = init.method ?? "GET";
    const exchange = this.#exchanges[index];
    // A request to another host is answered only when the recording names it by its whole URL,
    // and the token never goes there; a whole URL on the API host still needs the token.
    const recorded = exchange?.request.path ?? "";
    const wholeUrl = recorded.startsWith("https://");
    const offApi =
      wholeUrl && new URL(recorded).host !== new URL(this.#apiUrl).host;
    assert.ok(
      offApi || url.startsWith(this.#apiUrl),
      `request ${index} left the API: ${url}`,
    );
    const path = wholeUrl ? url : url.slice(this.#apiUrl.length);
    const body =
      typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    assert.ok(
      exchange !== undefined,
      `request ${index} (${method} ${path}) is not in the recording`,
    );
    const { check } = exchange.request;
    assert.deepEqual(
      { method, path, body: check === undefined ? body : undefined },
      {
        method: exchange.request.method,
        path: exchange.request.path,
        body: exchange.request.body,
      },
      `request ${index} differs from the recording`,
    );
    check?.(body);
    assert.equal(
      init.redirect,
      "manual",
      `request ${index} would follow a redirect`,
    );
    const headers = new Headers(init.headers);
    assert.equal(
      headers.get("authorization"),
      offApi ? null : `Bearer ${this.#token}`,
      `request ${index} sent the wrong credential`,
    );
    const {
      status,
      body: responseBody,
      text,
      headers: extra,
    } = exchange.response;
    this.sent.push({ method, path, body, status, responseBody });
    if (text !== undefined) {
      return new Response(text, {
        status,
        headers: { "content-type": "text/plain", ...extra },
      });
    }
    return new Response(
      responseBody === undefined ? null : JSON.stringify(responseBody),
      {
        status,
        headers: { "content-type": "application/json", ...extra },
      },
    );
  };

  /** Fails when the adapter stopped before making every recorded request. */
  assertDone(): void {
    assert.equal(
      this.sent.length,
      this.#exchanges.length,
      `${this.#exchanges.length - this.sent.length} recorded requests were never made`,
    );
  }
}
