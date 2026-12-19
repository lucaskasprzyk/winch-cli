import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type FetchLike, GitHubClient } from "../src/github/client.ts";
import { TokenWatch } from "../src/github/token.ts";

// GitHubClient.send() and a request that does not reach GitHub (#157): a GET is tried once more,
// a write is not, and the error names the cause. The stand-in `fetch` is played, no network.

const PATH = "/repos/acme/widgets/pulls/100";
const TOKEN = "ghp_invented";

function reset(): TypeError {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });
}

function ok(): Response {
  return new Response("{}", { status: 200 });
}

function client(fetch: FetchLike): GitHubClient {
  return new GitHubClient({
    env: { GITHUB_TOKEN: TOKEN },
    fetch,
    error: (kind, message) => new Error(`${kind}: ${message}`),
  });
}

/** A stand-in that plays `answers` in order (a thrown value fails the call) and counts calls. */
function playing(answers: Array<() => Response | Error>) {
  const state = { calls: 0 };
  const fetch: FetchLike = async () => {
    const answer = answers[Math.min(state.calls, answers.length - 1)]?.();
    state.calls += 1;
    if (answer instanceof Error) throw answer;
    return answer as Response;
  };
  return { state, fetch };
}

describe("GitHubClient: a GET that does not reach GitHub", () => {
  it("is tried once more and returns the second answer", async () => {
    const { state, fetch } = playing([reset, ok]);
    assert.deepEqual(await client(fetch).call("GET", PATH), {});
    assert.equal(state.calls, 2);
  });

  it("rejects after exactly 2 calls when both fail, naming the cause code", async () => {
    const { state, fetch } = playing([reset]);
    await assert.rejects(
      client(fetch).call("GET", PATH),
      new RegExp(
        `GET ${PATH} did not reach GitHub: fetch failed \\(ECONNRESET\\)`,
      ),
    );
    assert.equal(state.calls, 2);
  });

  it("names the message of a cause with no code", async () => {
    const { fetch } = playing([
      () => new TypeError("fetch failed", { cause: new Error("socket gone") }),
    ]);
    await assert.rejects(
      client(fetch).call("GET", PATH),
      /did not reach GitHub: fetch failed \(socket gone\)/,
    );
  });

  it("gives the bare message when the error has no cause", async () => {
    const { fetch } = playing([() => new TypeError("fetch failed")]);
    await assert.rejects(client(fetch).call("GET", PATH), (error: Error) =>
      error.message.endsWith("did not reach GitHub: fetch failed"),
    );
  });
});

describe("GitHubClient: a write that does not reach GitHub", () => {
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    it(`${method} is tried once and the error names the cause`, async () => {
      const { state, fetch } = playing([reset, ok]);
      await assert.rejects(
        client(fetch).call(method, PATH, { a: 1 }),
        new RegExp(
          `${method} ${PATH} did not reach GitHub: fetch failed \\(ECONNRESET\\)`,
        ),
      );
      assert.equal(state.calls, 1);
    });
  }

  it("graphql() is tried once", async () => {
    const { state, fetch } = playing([reset, ok]);
    await assert.rejects(
      client(fetch).graphql("Op", "query { viewer { login } }", {}),
      /POST \/graphql did not reach GitHub: fetch failed \(ECONNRESET\)/,
    );
    assert.equal(state.calls, 1);
  });
});

describe("GitHubClient: graphql() and the API address", () => {
  function at(apiUrl: string | undefined, fetch: FetchLike): GitHubClient {
    return new GitHubClient({
      env: { GITHUB_TOKEN: TOKEN },
      fetch,
      apiUrl,
      error: (kind, message) => new Error(`${kind}: ${message}`),
    });
  }

  function dataAnswer(): Response {
    return new Response('{"data":{"ok":true}}', { status: 200 });
  }

  it("sends POST <api>/graphql on a loopback API address", async () => {
    const urls: string[] = [];
    const methods: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      urls.push(url);
      methods.push(String(init.method));
      return dataAnswer();
    };
    const data = await at("http://127.0.0.1:4010", fetch).graphql(
      "Op",
      "query { viewer { login } }",
      {},
    );
    assert.deepEqual(data, { ok: true });
    assert.deepEqual(urls, ["http://127.0.0.1:4010/graphql"]);
    assert.deepEqual(methods, ["POST"]);
  });

  it("sends POST https://api.github.com/graphql on the default address", async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      return dataAnswer();
    };
    await at(undefined, fetch).graphql("Op", "query { a }", {});
    assert.deepEqual(urls, ["https://api.github.com/graphql"]);
  });

  for (const address of [
    "https://ghe.example.com/api/v3",
    "https://example.com",
    "https://127.0.0.1:4010",
  ]) {
    it(`throws invalid with nothing sent on ${address}`, async () => {
      const { state, fetch } = playing([dataAnswer]);
      await assert.rejects(
        at(address, fetch).graphql("Op", "query { a }", {}),
        /^Error: invalid: Op needs GitHub's GraphQL API/,
      );
      assert.equal(state.calls, 0);
    });
  }
});

describe("GitHubClient: a GET that GitHub answers", () => {
  it("with 500 is not tried again", async () => {
    const { state, fetch } = playing([
      () => new Response('{"message":"boom"}', { status: 500 }),
      ok,
    ]);
    await assert.rejects(
      client(fetch).call("GET", PATH),
      /GitHub answered 500 to GET .*boom/,
    );
    assert.equal(state.calls, 1);
  });

  it("with 401 is not tried again and still goes through the token watch", async () => {
    const { state, fetch } = playing([
      ok,
      () => new Response('{"message":"Bad credentials"}', { status: 401 }),
      ok,
    ]);
    const watch = new TokenWatch({}, () => new Date(0), fetch);
    const github = client(watch.fetch);
    await github.call("GET", PATH);
    await assert.rejects(
      github.call("GET", PATH),
      /GitHub answered 401 to GET .*Bad credentials/,
    );
    assert.equal(state.calls, 2);
    assert.match(watch.refusal ?? "", /401 to GET .*Bad credentials/);
  });
});
