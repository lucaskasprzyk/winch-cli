import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type RecordedExchange,
  RecordedFetch,
} from "./helpers/recorded-fetch.ts";

// The player of recorded GitHub answers holds the token to the API: a request to another host
// (the signed link to a job's log, #67) must be recorded by its whole URL and carry no token.

const API = "https://api.github.com";
const TOKEN = "test-token-not-real";
const OFF_API = "https://results.actions.example/logs/job-6001.txt?sig=x";

const onApi: RecordedExchange = {
  request: {
    method: "GET",
    path: "/repos/acme/widgets/actions/jobs/6001/logs",
  },
  response: { status: 302, headers: { location: OFF_API } },
};
const offApi: RecordedExchange = {
  request: { method: "GET", path: OFF_API },
  response: { status: 200, text: "the log\n" },
};

function player(exchanges: RecordedExchange[]) {
  return new RecordedFetch(exchanges, { apiUrl: API, token: TOKEN });
}

const withToken = {
  method: "GET",
  redirect: "manual" as const,
  headers: { authorization: `Bearer ${TOKEN}` },
};
const withoutToken = { method: "GET", redirect: "manual" as const };

describe("the recorded fetch off the API (#67)", () => {
  it("answers a recorded off-API request that carries no token, with the recorded text", async () => {
    const p = player([onApi, offApi]);
    assert.equal(
      (await p.fetch(`${API}${onApi.request.path}`, withToken)).status,
      302,
    );
    const answer = await p.fetch(OFF_API, withoutToken);
    assert.equal(await answer.text(), "the log\n");
    p.assertDone();
  });

  it("fails a token sent off the API", async () => {
    const p = player([offApi]);
    await assert.rejects(
      p.fetch(OFF_API, withToken),
      /request 0 sent the wrong credential/,
    );
  });

  it("fails an off-API URL that is not recorded as the next request", async () => {
    const p = player([onApi]);
    await assert.rejects(
      p.fetch(OFF_API, withoutToken),
      /request 0 left the API: https:\/\/results\.actions\.example/,
    );
    const other = player([offApi]);
    await assert.rejects(
      other.fetch("https://elsewhere.example/log.txt", withoutToken),
      /request 0 differs from the recording/,
    );
  });

  it("fails a whole URL recorded on the API host that is sent without the token", async () => {
    const whole = `${API}/repos/acme/widgets/actions/jobs/6001/logs`;
    const p = player([{ ...onApi, request: { method: "GET", path: whole } }]);
    await assert.rejects(
      p.fetch(whole, withoutToken),
      /request 0 sent the wrong credential/,
    );
  });

  it("still fails an API request without the token", async () => {
    const p = player([onApi]);
    await assert.rejects(
      p.fetch(`${API}${onApi.request.path}`, withoutToken),
      /request 0 sent the wrong credential/,
    );
  });
});
