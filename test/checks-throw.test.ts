import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { run } from "../src/main.ts";
import type { ExecutionRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { git, makeRepos, type Repos } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RunAgent,
  runAgent,
  STAND_IN_ACTIONS,
  STAND_IN_STEPS,
} from "./helpers/run-agent.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import {
  BRANCH,
  envWith,
  type FaultyTracker,
  ITEM_DIR,
  onOrigin,
  trackerWith,
} from "./helpers/step-run.ts";

// #161: a check that moves the item branch, and a step whose `stdout` throws on the first
// `Check:` line, so the checks end with an exception. `winch run` in process, with stand-in
// agents and the in-memory host and tracker: no model, no network.

const CHECK =
  "git -c user.name=check -c user.email=check@example.invalid commit -q --allow-empty -m check";

const scratch = mkdtempSync(join(tmpdir(), "winch-checks-throw-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
});

/** `winch run 1` in process; `throwOnCheck` makes the first `Check:` line of stdout throw. */
async function runIn(
  work: string,
  agent: RunAgent,
  tracker: FaultyTracker,
  host: MemoryHost,
  throwOnCheck: boolean,
) {
  let stdout = "";
  let stderr = "";
  let thrown = false;
  const code = await run(
    ["run", "1"],
    {
      stdout: (text) => {
        if (throwOnCheck && !thrown && text.startsWith("Check:")) {
          thrown = true;
          throw new Error("stdout broke on the Check: line");
        }
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    {
      cwd: work,
      env: envWith(agent.bin),
      tracker: () => tracker,
      host: () => host,
      steps: STAND_IN_STEPS,
      actions: STAND_IN_ACTIONS,
    },
  );
  return { code, stdout, stderr, thrown };
}

describe("winch run: a check that moves the branch and a stdout that throws (#161)", () => {
  it("publishes no commit of the check, and a later run in a fresh clone does not bring it back", async () => {
    const r = makeRepos({
      [SETUP_PATH]: `${MAIN_SETUP}checks: [${JSON.stringify(CHECK)}]\nlimits: { rounds: 3, fix-attempts: 2 }\n`,
    });
    repos.push(r);
    const tracker = trackerWith();
    const host = new MemoryHost();
    const files = { "src/feature.ts": "export const feature = 1;\n" };

    const first = await runIn(
      r.work,
      runAgent(scratch, {
        plan: [{ phases: 1 }],
        "plan-review": [{ verdict: "approve" }],
        phase: [{ files }],
      }),
      tracker,
      host,
      true,
    );
    assert.equal(first.thrown, true, `${first.stdout}\n${first.stderr}`);
    assert.equal(first.code, 1, first.stderr);
    const record = JSON.parse(
      onOrigin(r, `${ITEM_DIR}/execution-record.json`),
    ) as ExecutionRecord;
    assert.equal(record.stopped?.reason, "internal-error");
    const subjects = () => git(r.origin, "log", "--format=%s", BRANCH);
    assert.doesNotMatch(subjects(), /^check$/m);

    // CI makes a fresh clone for every start.
    const fresh = mkdtempSync(join(r.root, "fresh-"));
    git(r.root, "clone", "--quiet", r.origin, fresh);
    const second = await runIn(
      fresh,
      runAgent(scratch, {
        phase: [{ files }],
        review: [{ verdict: "approve" }],
      }),
      tracker,
      host,
      false,
    );
    assert.equal(second.code, 0, second.stderr);
    assert.doesNotMatch(subjects(), /^check$/m);
  });
});
