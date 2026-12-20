import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { answersText, descriptionQuestion, sha256Of } from "../src/answers.ts";
import { AGAIN_EXIT, closeItem } from "../src/close.ts";
import {
  type CodeHost,
  HostError,
  type MergeAnswer,
  type MergeText,
} from "../src/host/contract.ts";
import { GitHubHost } from "../src/host/github.ts";
import { run } from "../src/main.ts";
import { mergeText, settleMerge } from "../src/merge.ts";
import { parseRecord, RECORD_FILE, serializeRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import type { ItemSession } from "../src/step.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { MemoryHost, type StoredCheck } from "./helpers/memory-host.ts";
import { RecordedFetch } from "./helpers/recorded-fetch.ts";
import { runAgent } from "./helpers/run-agent.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import {
  ACTOR,
  BRANCH,
  envWith,
  type FaultyTracker,
  ITEM_DIR,
  seedBranch,
  trackerWith,
} from "./helpers/step-run.ts";

// Who merges after the review approved (#68): `winch run` on an item whose phases are done and
// whose pull request the reviewer approved, with every answer of the host from a stand-in.

const REVIEWER = "winch-reviewer[bot]";
const BINDING = `reviewer:\n  identity: "${REVIEWER}"\n  weight: { ci: binding }\n`;
const CI_ENV = {
  CI: "true",
  GITHUB_ACTIONS: "true",
  OPENROUTER_API_KEY: "openrouter-key-for-the-review",
};
const APPROVE =
  "# Review: Add a greeting\n\nVerdict: approve\n\n## Ran\n\n- required check `check` on the head → success\n\n## Findings\n\nnone\n";
const ASKS =
  "# Review: Add a greeting\n\nVerdict: request-changes\n\n## Ran\n\n- required check `check` on the head → success\n\n## Findings\n\n### F1. critical — greet has no default for an empty name — status: open\n\nWhere: greet.cjs:1\nWhat: an empty name is greeted as Hello.\nEvidence: the required check does not cover it.\nFix: greet the world when the name is empty.\n";
const TURNS = {
  plan: [{ phases: 2 }],
  "plan-review": [{ verdict: "approve" as const }],
  phase: [{}],
  review: [{ review: APPROVE }],
};
const MERGE_COMMIT = "c".repeat(40);
const MOVED_AWAY = "d".repeat(40);
const EMPTY = { title: "Approved", fields: [], sections: [] };

const scratch = mkdtempSync(join(tmpdir(), "winch-merge-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

function reposWith(setup: string, base: Record<string, string> = {}): Repos {
  const r = makeRepos({
    ...base,
    [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: ["true"]\nlimits: { rounds: 3, fix-attempts: 2 }\n${setup}`,
  });
  repos.push(r);
  return r;
}

interface World {
  r: Repos;
  host: MemoryHost;
  tracker: FaultyTracker;
  agent: ReturnType<typeof runAgent>;
  /** The pull request's head, which the reviewer approved. */
  head: string;
}

async function start(w: World, ci = true, args: string[] = []) {
  const out = { stdout: "", stderr: "" };
  const code = await run(
    ["run", "1", ...args],
    {
      stdout: (text) => {
        out.stdout += text;
      },
      stderr: (text) => {
        out.stderr += text;
      },
    },
    {
      cwd: w.r.work,
      env: envWith(w.agent.bin, ci ? CI_ENV : {}),
      tracker: () => w.tracker,
      host: () => w.host,
      pause: async () => {},
    },
  );
  return { code, ...out };
}

/** The item folder as `winch run` left it when the review of round 1 waits for its publishing. */
const item: Record<string, string> = {};

before(async () => {
  const r = reposWith(BINDING);
  const host = new MemoryHost(REVIEWER);
  const w = {
    r,
    host,
    tracker: trackerWith(),
    agent: runAgent(scratch, TURNS),
    head: "",
  };
  const result = await start(w);
  assert.match(result.stdout, /^Run: item 1 waits: /m, result.stderr);
  for (const path of git(
    r.origin,
    "ls-tree",
    "-r",
    "--name-only",
    BRANCH,
    ITEM_DIR,
  ).split("\n")) {
    item[path.slice(ITEM_DIR.length + 1)] =
      `${git(r.origin, "show", `${BRANCH}:${path}`)}\n`;
  }
  assert.equal(
    parseRecord(item[RECORD_FILE] as string).pullRequest?.id,
    host.pulls[0]?.id,
  );
});

function check(w: World, fields: Partial<StoredCheck> = {}): void {
  w.host.reportCheck({
    name: "check",
    conclusion: "success",
    link: "https://host.example/runs/1",
    commit: w.head,
    required: true,
    ...fields,
  });
}

/** `item` with one file changed; a changed plan keeps its review and its admission. */
function changed(
  name: string,
  change: (text: string) => string,
): Record<string, string> {
  const was = item[name] as string;
  const now = change(was);
  assert.notEqual(now, was, `${name} is not changed`);
  return Object.fromEntries(
    Object.entries(item).map(([path, text]) => [
      path,
      path === name
        ? now
        : text.replaceAll(
            sha256Of(Buffer.from(was)),
            sha256Of(Buffer.from(now)),
          ),
    ]),
  );
}

/** `seedBranch` with a change of the clone beyond the files. */
function seedEdited(
  r: Repos,
  files: Record<string, string>,
  edit: (dir: string) => void,
): void {
  const dir = mkdtempSync(join(r.root, "seed-edited-"));
  git(r.root, "clone", "--quiet", r.origin, dir);
  git(dir, "switch", "--quiet", "-c", BRANCH);
  for (const [path, text] of Object.entries(files)) {
    writeFile(join(dir, path), text);
  }
  edit(dir);
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "-m", "Seed the branch");
  git(dir, "push", "--quiet", "origin", BRANCH);
}

/** An item whose pull request the reviewer approved, with every condition met by default. */
async function approved(
  options: {
    setup?: string;
    files?: Record<string, string>;
    checks?: Partial<StoredCheck>[];
    /** Files on the default branch, outside the item's folder. */
    base?: Record<string, string>;
    /** What the item branch changes beyond the item's folder, in a clone of it. */
    edit?: (dir: string) => void;
  } = {},
): Promise<World> {
  const r = reposWith(options.setup ?? `${BINDING}merge: auto\n`, options.base);
  const itemFiles = Object.fromEntries(
    Object.entries(options.files ?? item).map(([name, text]) => [
      `${ITEM_DIR}/${name}`,
      text,
    ]),
  );
  if (options.edit === undefined) seedBranch(r, itemFiles);
  else seedEdited(r, itemFiles, options.edit);
  const host = new MemoryHost(REVIEWER);
  const head = git(r.origin, "rev-parse", `refs/heads/${BRANCH}`);
  host.headOf = () => head;
  const id = host.addPull({ branch: BRANCH });
  assert.equal(id, parseRecord(item[RECORD_FILE] as string).pullRequest?.id);
  await host.submitReview(id, head, "approve", EMPTY);
  const w = {
    r,
    host,
    tracker: trackerWith(),
    agent: runAgent(scratch, TURNS),
    head,
  };
  for (const fields of options.checks ?? [{}]) check(w, fields);
  return w;
}

function pull(w: World) {
  const [only] = w.host.pulls;
  assert.ok(only !== undefined);
  return only;
}

function comments(w: World): string[] {
  return pull(w).comments.map(({ body }) => w.host.shownBody(body));
}

/** Calls `then` in place of the `n`th call of an operation of the host, and the host before. */
function onCall<K extends "pullRequestState" | "verdictFor" | "writeComment">(
  w: World,
  operation: K,
  n: number,
  then: () => void | Promise<void>,
): void {
  const real = w.host[operation].bind(w.host) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  let calls = 0;
  (w.host as unknown as Record<string, unknown>)[operation] = async (
    ...args: unknown[]
  ) => {
    calls += 1;
    if (calls === n) await then();
    return real(...args);
  };
}

/** What the host did for the one request to merge `w` got, and that it got no other. */
function mergedHead(w: World): string | null {
  assert.ok(w.host.mergeCalls.length <= 1, "the host was asked more than once");
  assert.equal(pull(w).autoMerge, null, "the automatic merge was turned on");
  return pull(w).mergeCommit === null ? null : pull(w).head;
}

/** Nothing was merged, and the host was not asked to. */
function assertNotAsked(w: World): void {
  assert.deepEqual(w.host.mergeCalls, []);
  assert.equal(mergedHead(w), null);
}

/** Somebody else's commit on the item branch on origin. */
function pushOther(w: World): string {
  const dir = mkdtempSync(join(w.r.root, "other-"));
  git(w.r.root, "clone", "--quiet", "--branch", BRANCH, w.r.origin, dir);
  git(dir, "commit", "--quiet", "--allow-empty", "-m", "Another change");
  git(dir, "push", "--quiet", "origin", BRANCH);
  return git(dir, "rev-parse", "HEAD");
}

const DONE = /^Run: item 1 is done: the binding review approved [0-9a-f]{40}/m;

describe("the merge after a binding approve (#68)", () => {
  it("is asked for once, for the approved head, when every condition holds, with no agent, commit or comment", async () => {
    const w = await approved();
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(w.host.mergeCalls, [
      { pullRequestId: pull(w).id, head: w.head },
    ]);
    assert.match(result.stdout, DONE);
    assert.ok(result.stdout.endsWith(`\nMerge: ${w.head} merged\n`));
    assert.deepEqual(comments(w), []);
    assert.deepEqual(w.agent.seen(), []);
    assert.equal(
      git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}`),
      w.head,
      "the approved head moved",
    );
  });

  it("is not asked for with merge manual or left out, and one comment says a person merges", async () => {
    for (const setup of [BINDING, `${BINDING}merge: manual\n`]) {
      const w = await approved({ setup });
      for (const _ of [1, 2]) {
        const result = await start(w);
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, DONE);
        assert.match(
          result.stdout,
          /^Merge: a person merges \(merge: manual\)$/m,
        );
      }
      assertNotAsked(w);
      assert.equal(comments(w).length, 1);
      assert.match(comments(w)[0] ?? "", /A person merges\n/);
      assert.ok(comments(w)[0]?.includes(w.head));
    }
  });

  async function bypassing(may: boolean | null): Promise<World> {
    const w = await approved();
    w.host.bypass = may;
    return w;
  }

  const missing: [string, () => Promise<World>, RegExp, RegExp][] = [
    [
      "winch's account may bypass the branch rules",
      () => bypassing(true),
      /^Merge: not merged: winch may bypass the branch rules$/m,
      /the host says that the account winch uses may bypass the rules .* applies to administrators too, or winch has a token without the right to bypass it\./,
    ],
    [
      "the host does not say whether winch's account may bypass the branch rules",
      () => bypassing(null),
      /^Merge: not merged: winch may bypass the branch rules$/m,
      /the host does not say whether the account winch uses may bypass the rules /,
    ],
    [
      "no required check has reported",
      () => approved({ checks: [{ required: false }] }),
      /^Merge: not merged: the required checks are not green$/m,
      /The required checks are not green: none has reported on this head/,
    ],
    [
      "a required check still runs",
      () => approved({ checks: [{}, { name: "slow", conclusion: "pending" }] }),
      /^Merge: not merged: the required checks are not green$/m,
      /The required checks are not green: slow \(pending\)\. It holds once/,
    ],
    [
      "a required check failed",
      () => approved({ checks: [{}, { name: "lint", conclusion: "failure" }] }),
      /^Merge: not merged: the required checks are not green$/m,
      /The required checks are not green: lint \(failure\)\. It holds once/,
    ],
    [
      "the plan marks a condition check: agent-product",
      () =>
        approved({
          files: changed("plan.md", (text) =>
            text.replace(
              "\n## Phase 2",
              "- the page shows it — check: agent-product — open the page\n\n## Phase 2",
            ),
          ),
        }),
      /^Merge: not merged: something is not checked$/m,
      /Something is not checked: plan\.md marks check: agent-product in phase 1\. /,
    ],
    [
      "a phase file says not checked",
      () =>
        approved({
          files: changed("phases/2.md", (text) =>
            text.replace(
              "## Conditions\n",
              "## Conditions\n\n- the page shows it: Not checked: agent-product\n",
            ),
          ),
        }),
      /^Merge: not merged: something is not checked$/m,
      /Something is not checked: phases\/2\.md says "not checked"/,
    ],
    [
      "a phase file has no conditions to read",
      () =>
        approved({
          files: changed("phases/1.md", (text) =>
            text.replace("## Conditions", "## Notes"),
          ),
        }),
      /^Merge: not merged: something is not checked$/m,
      /Something is not checked: phases\/1\.md on this head has no "## Conditions"/,
    ],
    [
      "a phase file has nothing under its conditions",
      () =>
        approved({
          files: changed("phases/1.md", (text) =>
            text.replace(
              /## Conditions\n[\s\S]*?(?=\n## |$)/,
              "## Conditions\n",
            ),
          ),
        }),
      /^Merge: not merged: something is not checked$/m,
      /Something is not checked: phases\/1\.md on this head has no "## Conditions" to read, or nothing under it/,
    ],
    [
      "the plan marks a condition check: human",
      () =>
        approved({
          files: changed("plan.md", (text) =>
            text.replace(
              "\n## Open questions",
              "- it reads well — check: human — a person reads it\n\n## Open questions",
            ),
          ),
        }),
      /^Merge: not merged: something is open for a person$/m,
      /Something is open for a person: plan\.md marks check: human in phase 2, /,
    ],
    [
      "the item carries needs-human",
      async () => {
        const w = await approved();
        w.tracker.setSignalBy(
          "1",
          "needs-human",
          ACTOR,
          "2026-12-01T10:00:00Z",
        );
        return w;
      },
      /^Merge: not merged: something is open for a person$/m,
      /Something is open for a person: the item carries the signal needs-human\./,
    ],
    [
      "the approve was dismissed after the run read it",
      async () => {
        const w = await approved();
        onCall(w, "verdictFor", 2, () =>
          w.host.dismissLatestReview(pull(w).id, REVIEWER),
        );
        return w;
      },
      /^Merge: not merged: the binding verdict is not an approve$/m,
      /The binding verdict is not an approve: no review of winch-reviewer\[bot\] stands on this head\./,
    ],
    [
      "the reviewer requested changes after the run read the approve",
      async () => {
        const w = await approved();
        onCall(w, "verdictFor", 2, async () => {
          await w.host.submitReview(
            pull(w).id,
            w.head,
            "request-changes",
            EMPTY,
          );
        });
        return w;
      },
      /^Merge: not merged: the binding verdict is not an approve$/m,
      /The binding verdict is not an approve: winch-reviewer\[bot\] requests changes on this head\./,
    ],
  ];
  for (const [name, world, line, said] of missing) {
    it(`is not asked for when ${name}, and the comment names that condition alone`, async () => {
      const w = await world();
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assertNotAsked(w);
      assert.match(result.stdout, line);
      assert.equal(comments(w).length, 1);
      assert.match(
        comments(w)[0] ?? "",
        /winch does not merge: 1 condition is missing\n/,
      );
      assert.match(comments(w)[0] ?? "", said);
      assert.match(comments(w)[0] ?? "", /Until then a person merges\./);
    });
  }

  it("names every missing condition in one comment", async () => {
    const w = await approved({ checks: [] });
    w.tracker.setSignalBy("1", "needs-human", ACTOR, "2026-12-01T10:00:00Z");
    const result = await start(w);
    assert.match(
      result.stdout,
      /^Merge: not merged: something is open for a person; the required checks are not green$/m,
    );
    assert.equal(comments(w).length, 1);
    const said = comments(w)[0] ?? "";
    assert.match(said, /2 conditions are missing/);
    assert.match(said, /the item carries the signal needs-human\. /);
    assert.match(said, /The required checks are not green: none has reported/);
  });

  it("reads the state, the checks and then the verdict again, right before it asks the host", async () => {
    const w = await approved();
    const calls: string[] = [];
    w.host = new Proxy(w.host, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.push(String(name));
          return value.apply(target, args);
        };
      },
    });
    assert.equal((await start(w)).code, 0);
    const at = calls.indexOf("mergePullRequest");
    // The walk's own two reads come first.
    assert.deepEqual(calls.slice(0, at), [
      "pullRequestState",
      "verdictFor",
      "pullRequestState",
      "mayBypassRules",
      "requiredCheckNames",
      "requiredChecks",
      "verdictFor",
    ]);
  });
});

describe("merge: auto without a binding review (#68)", () => {
  it("merges nothing after an advisory approve, locally or on CI, and the comment names the verdict", async () => {
    for (const [ci, setup] of [
      [true, "merge: auto\n"],
      [false, `${BINDING}merge: auto\n`],
    ] as const) {
      const w = await approved({ setup });
      const result = await start(w, ci);
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stdout,
        /^Run: item 1 is done: the review of round 1 approved\nMerge: not merged: the binding verdict is not an approve$/m,
      );
      assertNotAsked(w);
      const said = comments(w).filter((text) => /Merge of item 1/.test(text));
      assert.equal(said.length, 1);
      assert.match(
        said[0] ?? "",
        /the review of this run is advisory\. It holds with reviewer\.weight\.ci: binding and reviewer\.identity in \.winch\/setup\.yaml on the default branch, and a run on CI/,
      );
    }
  });

  it("reads the item again after the review, whose attempt took needs-human off", async () => {
    const w = await approved({ setup: "merge: auto\n" });
    w.tracker.setSignalBy("1", "needs-human", ACTOR, "2026-12-01T10:00:00Z");
    const result = await start(w);
    assert.match(
      result.stdout,
      /^Merge: not merged: the binding verdict is not an approve$/m,
    );
  });

  it("waits when a head was pushed while the review ran, and says nothing of it as approved", async () => {
    const w = await approved({ setup: "merge: auto\n" });
    let pushed = "";
    onCall(w, "writeComment", 1, () => {
      pushed = pushOther(w);
      w.host.push(pull(w).id, pushed);
    });
    const result = await start(w, false);
    assert.equal(result.code, 0, result.stderr);
    assert.notEqual(pushed, "");
    assert.match(
      result.stdout,
      new RegExp(
        `^Run: item 1 waits: the head of \\S+ is ${pushed}, not ${w.head}, which the review approved; `,
        "m",
      ),
    );
    assert.doesNotMatch(result.stdout, /is done|^Merge: /m);
    assert.ok(!comments(w).some((text) => /Merge of item 1/.test(text)));
    assertNotAsked(w);
  });

  it("is done when the item's merge closed it while the review ran", async () => {
    const w = await approved({ setup: "merge: auto\n" });
    onCall(w, "writeComment", 1, async () => {
      w.host.merge(pull(w).id, MERGE_COMMIT);
      await w.tracker.closeIfOpen("1");
    });
    const result = await start(w, false);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      result.stdout.endsWith(
        `Run: item 1 is done: the review of round 1 approved\nMerge: ${w.head} merged\n`,
      ),
      result.stdout,
    );
    assert.deepEqual(w.host.mergeCalls, []);
  });

  it("exits 1 without is done when the item cannot be read after the review", async () => {
    const w = await approved({ setup: "merge: auto\n" });
    onCall(w, "writeComment", 1, () => {
      w.tracker.read = () => Promise.reject(new Error("no tracker on purpose"));
    });
    const result = await start(w, false);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /^winch run: who merges item 1 is not settled: no tracker on purpose$/m,
    );
    assert.doesNotMatch(result.stdout, /is done|^Merge: /m);
  });

  it("does not call an item done that a merge closed while the run still had work", async () => {
    const w = await approved({ setup: "merge: auto\n" });
    w.agent = runAgent(scratch, { ...TURNS, review: [{ review: ASKS }] });
    onCall(w, "writeComment", 1, async () => {
      w.host.merge(pull(w).id, MERGE_COMMIT);
      await w.tracker.closeIfOpen("1");
    });
    const result = await start(w, false);
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /^winch run: item 1 is closed$/m);
    assert.doesNotMatch(result.stdout, /is done/);
  });

  it("says nothing with merge manual after an advisory approve, as before", async () => {
    const w = await approved({ setup: "merge: manual\n" });
    const result = await start(w, false);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Run: item 1 is done: the review of round 1/m);
    assert.doesNotMatch(result.stdout, /^Merge: /m);
    assert.ok(!comments(w).some((text) => /Merge of item 1/.test(text)));
  });
});

describe("a head that moved and the host's answers (#68)", () => {
  const MOVED = "b".repeat(40);

  /** The host answers the merge as `answer` does, given the host's own way to answer. */
  function onMerge(
    w: World,
    answer: (merge: () => Promise<MergeAnswer>) => Promise<MergeAnswer>,
  ): void {
    const real = w.host.mergePullRequest.bind(w.host);
    w.host.mergePullRequest = (id, head, text) =>
      answer(() => real(id, head, text));
  }

  it("merges nothing and writes nothing when the head moved after the approve", async () => {
    for (const move of ["before", "in"] as const) {
      const w = await approved();
      if (move === "before") {
        // The walk's read is the first; the second is the one before the conditions.
        onCall(w, "pullRequestState", 2, () => w.host.push(pull(w).id, MOVED));
      } else {
        onMerge(w, (merge) => {
          w.host.push(pull(w).id, MOVED);
          return merge();
        });
      }
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(mergedHead(w), null);
      assert.equal(w.host.mergeCalls.length, move === "before" ? 0 : 1);
      assert.deepEqual(comments(w), []);
      assert.doesNotMatch(result.stdout, /is done|^Merge: /m);
      assert.match(
        result.stdout,
        new RegExp(
          `^Run: item 1 waits: the head of \\S+ is ${MOVED}, not ${w.head}, which the review approved; nothing is merged, and the next review judges the new head$`,
          "m",
        ),
      );
    }
  });

  it("says after a moved head only what the host said and what it read after that", async () => {
    for (const [read, after] of [
      [true, "the pull request showed that commit as its head after that"],
      [false, "the pull request could not be read after that"],
    ] as const) {
      const w = await approved();
      onMerge(w, async () => {
        if (!read) w.host.fail("state");
        return { kind: "moved" };
      });
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stdout,
        new RegExp(
          `^Run: item 1 waits: the host said that the head of \\S+ is not ${w.head}, which the review approved, and ${after}; winch's request merged nothing, and the next run reads the pull request again$`,
          "m",
        ),
      );
      assert.doesNotMatch(result.stdout, /another commit|is done|^Merge: /m);
      assert.deepEqual(comments(w), []);
    }
  });

  it("reads the pull request again after a refusal: merged is done, closed fails, neither with a comment", async () => {
    for (const meanwhile of ["merged", "closed"] as const) {
      const w = await approved();
      onMerge(w, (merge) => {
        if (meanwhile === "merged") w.host.merge(pull(w).id, MERGE_COMMIT);
        else w.host.close(pull(w).id);
        return merge();
      });
      const result = await start(w);
      assert.equal(w.host.mergeCalls.length, 1);
      assert.deepEqual(comments(w), []);
      if (meanwhile === "merged") {
        assert.equal(result.code, 0, result.stderr);
        assert.ok(result.stdout.endsWith(`\nMerge: ${w.head} merged\n`));
      } else {
        assert.equal(result.code, 1);
        assert.match(
          result.stderr,
          /is not settled: \S+ is closed, not open$/m,
        );
        assert.doesNotMatch(result.stdout, /is done|^Merge: /m);
      }
    }
  });

  it("leaves a required check that never reported beside a green one to the host's rules, whose refusal it reports", async () => {
    const w = await approved({
      checks: [{}, { name: "slow", required: false }],
    });
    // The host lists only required checks that reported; its rule knows the one that did not.
    w.host.mergeRefusal = 'Required status check "other" is expected.';
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(w.host.mergeCalls.length, 1);
    assert.equal(mergedHead(w), null);
    assert.match(
      result.stderr,
      /the host refused to merge \S+: Required status/,
    );
    assert.equal(comments(w).length, 1);
    assert.match(comments(w)[0] ?? "", /The host refused the merge\n/);
  });

  it("claims only that its own request merged nothing when it cannot look after a refusal", async () => {
    const w = await approved();
    onMerge(w, async () => {
      w.host.fail("state");
      return { kind: "refused", said: "no" };
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(comments(w).length, 1);
    const said = comments(w)[0] ?? "";
    assert.match(said, /and the host refused: this request merged nothing\./);
    assert.match(said, /looks at the pull request; when it is still open, /);
    assert.doesNotMatch(said, /Nothing was merged/);
  });

  it("does not take the merge of another head for the approved one's", async () => {
    for (const when of ["after the walk's read", "during the call"]) {
      const w = await approved();
      const other = () => {
        w.host.push(pull(w).id, MOVED);
        w.host.merge(pull(w).id, MERGE_COMMIT);
      };
      if (when === "during the call") {
        onMerge(w, async () => {
          other();
          throw new HostError("failed", "the answer was lost");
        });
      } else onCall(w, "pullRequestState", 2, other);
      const result = await start(w);
      assert.equal(result.code, 1, when);
      assert.match(result.stderr, /is not settled: \S+ is merged, not open$/m);
      assert.doesNotMatch(result.stdout, /is done|^Merge: /m);
      assert.deepEqual(comments(w), []);
    }
  });

  it("fails without a comment when the pull request was closed or pointed elsewhere meanwhile", async () => {
    for (const [change, why] of [
      ["close", "is closed, not open"],
      ["base", 'targets "release", not the default branch main; .*'],
    ] as const) {
      for (const merge of ["auto", "manual"]) {
        const w = await approved({ setup: `${BINDING}merge: ${merge}\n` });
        onCall(w, "pullRequestState", 2, () => {
          if (change === "close") w.host.close(pull(w).id);
          else pull(w).base = "release";
        });
        const result = await start(w);
        assert.equal(result.code, 1);
        assert.match(
          result.stderr,
          new RegExp(
            `^winch run: who merges \\S+ is not settled: \\S+ ${why}$`,
            "m",
          ),
        );
        assertNotAsked(w);
        assert.deepEqual(comments(w), []);
        assert.doesNotMatch(result.stdout, /is done|^Merge: /m);
      }
    }
  });

  it("says once that the host refused, with the host's words on stderr only, and asks again in the next run", async () => {
    const w = await approved();
    w.host.mergeRefusal = "A rule of the branch says no";
    for (const asked of [1, 2]) {
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stderr,
        /^winch run: the host refused to merge \S+: A rule of the branch says no$/m,
      );
      assert.match(
        result.stdout,
        new RegExp(`^Merge: refused by the host for ${w.head}$`, "m"),
      );
      assert.equal(w.host.mergeCalls.length, asked);
    }
    assert.equal(pull(w).mergeCommit, null);
    assert.equal(pull(w).autoMerge, null);
    assert.equal(comments(w).length, 1);
    assert.match(comments(w)[0] ?? "", /The host refused the merge\n/);
    assert.doesNotMatch(comments(w)[0] ?? "", /A rule of the branch says no/);
    w.host.mergeRefusal = null;
    const result = await start(w);
    assert.match(result.stdout, new RegExp(`^Merge: ${w.head} merged$`, "m"));
    assert.equal(comments(w).length, 1);
  });

  it("knows a merge whose answer was lost as done", async () => {
    const w = await approved();
    onMerge(w, async (merge) => {
      await merge();
      throw new HostError("failed", "the answer was lost");
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.ok(result.stdout.endsWith(`\nMerge: ${w.head} merged\n`));
    assert.deepEqual(comments(w), []);
  });

  it("claims neither a merge nor a refusal when the host gives no answer and the pull request does not show a merge", async () => {
    for (const read of [true, false]) {
      const w = await approved();
      onMerge(w, (merge) => {
        w.host.fail("merge");
        if (!read) w.host.fail("state");
        return merge();
      });
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stderr,
        /^winch run: the host did not say whether it merged \S+: merge failed on purpose$/m,
      );
      if (!read) {
        assert.match(
          result.stderr,
          /^winch run: \S+ could not be read after the merge was asked for: state failed on purpose$/m,
        );
      }
      assert.match(
        result.stdout,
        new RegExp(
          `^Merge: not known for ${w.head}; look at the pull request$`,
          "m",
        ),
      );
      assert.equal(comments(w).length, 1);
      assert.match(
        comments(w)[0] ?? "",
        /winch does not know whether the host merged\n/,
      );
      assert.doesNotMatch(
        comments(w)[0] ?? "",
        /on purpose|refused|Nothing was merged/,
      );
    }
  });

  it("merges nothing and exits 1 when the checks or the verdict cannot be read", async () => {
    for (const unread of ["checks", "verdict", "bypass"] as const) {
      const w = await approved();
      if (unread === "verdict") {
        onCall(w, "verdictFor", 2, () => w.host.fail("verdict"));
      } else w.host.fail(unread);
      const result = await start(w);
      assert.equal(result.code, 1, unread);
      assert.match(
        result.stderr,
        new RegExp(
          `^winch run: who merges \\S+ is not settled: ${unread} failed on purpose$`,
          "m",
        ),
      );
      assertNotAsked(w);
      assert.deepEqual(comments(w), []);
      assert.doesNotMatch(result.stdout, /is done|^Merge: /m);
    }
  });

  it("exits 1 when what is missing could not be said on the pull request", async () => {
    for (const operation of ["comment", "comments"] as const) {
      const w = await approved({ checks: [] });
      w.host.fail(operation);
      const result = await start(w);
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        new RegExp(`is not settled: ${operation} failed on purpose$`, "m"),
      );
      assert.doesNotMatch(result.stdout, /is done|^Merge: /m);
      assertNotAsked(w);
      assert.deepEqual(comments(w), []);
    }
  });
});

describe("a run that comes again (#68)", () => {
  it("writes no second comment for the same conditions, and a new one when they change", async () => {
    const w = await approved({ checks: [{ conclusion: "pending" }] });
    await start(w);
    // GitHub may give a text back with other line ends, and a person may write after it.
    for (const one of pull(w).comments) {
      one.body = one.body.replaceAll("\n", "\r\n");
    }
    const at = "2099-01-01T00:00:00Z";
    w.host.addComment(pull(w).id, "alice", at, "I look at it tomorrow.\n");
    await start(w);
    assert.equal(comments(w).length, 2);
    check(w, { conclusion: "failure" });
    await start(w);
    assert.equal(comments(w).length, 3);
    // Back to what the first comment said: the latest is what a person reads.
    check(w, { conclusion: "pending" });
    await start(w);
    assert.equal(comments(w).length, 4);
  });

  it("writes its comment also after one that only starts like it", async () => {
    const w = await approved({ checks: [] });
    const at = "2099-01-01T00:00:00Z";
    w.host.addComment(
      pull(w).id,
      "alice",
      at,
      `### Merge of item 1\n\n- **Head:** ${w.head}\n\nAll is well.\n`,
    );
    await start(w);
    assert.equal(comments(w).length, 2);
  });

  it("is done, exit 0, when the pull request is merged at its head, by winch or by a person", async () => {
    for (const by of ["winch", "a person"]) {
      const w = await approved();
      if (by === "winch") await start(w);
      else w.host.merge(pull(w).id, MERGE_COMMIT);
      const calls = w.host.mergeCalls.length;
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(
        result.stdout,
        `Run: item 1 is done: its pull request ${pull(w).url} is merged, with the head ${w.head}\n`,
      );
      assert.equal(w.host.mergeCalls.length, calls);
      assert.deepEqual(comments(w), []);
    }
  });

  it("still fails when the pull request was merged at another head than the branch is at", async () => {
    const w = await approved();
    w.host.push(pull(w).id, MOVED_AWAY);
    w.host.merge(pull(w).id, MERGE_COMMIT);
    const result = await start(w);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /\S+ is merged, not open$/m);
  });

  it("still fails when the pull request was merged into another branch", async () => {
    for (const when of ["before the run", "after the walk's read"]) {
      const w = await approved();
      const merge = () => {
        pull(w).base = "release";
        w.host.merge(pull(w).id, MERGE_COMMIT);
      };
      if (when === "before the run") merge();
      else onCall(w, "pullRequestState", 2, merge);
      const result = await start(w);
      assert.equal(result.code, 1, when);
      assert.match(result.stderr, /\S+ is merged, not open$/m);
      assert.doesNotMatch(result.stdout, /^Merge: /m);
    }
  });

  it("after winch close: done while the item is closed, and asked about once a person opened it again", async () => {
    const w = await approved();
    await start(w);
    const io = { stdout: () => {}, stderr: () => {} };
    const shut = closed(w);
    assert.equal(
      await closeItem("1", io, {
        cwd: w.r.work,
        env: envWith(w.agent.bin, CI_ENV),
        tracker: () => shut.tracker,
        host: () => w.host,
      }),
      AGAIN_EXIT, // All is done but the checks of the merge commit, which did not report yet.
    );
    const again = await start(shut);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /^Run: item 1 is done: its pull request /);
    const reopened = await start(w);
    assert.equal(reopened.code, 1);
    assert.match(
      reopened.stderr,
      /item 1 is not taken: the merge of \S+ closed it/,
    );
    assert.doesNotMatch(reopened.stdout, /is done/);
    assert.equal(w.host.mergeCalls.length, 1);
  });

  it("settles nothing when a person merged the head between the walk and the conditions", async () => {
    for (const merge of ["auto", "manual"]) {
      const w = await approved({ setup: `${BINDING}merge: ${merge}\n` });
      onCall(w, "pullRequestState", 2, () =>
        w.host.merge(pull(w).id, MERGE_COMMIT),
      );
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stdout.endsWith(`\nMerge: ${w.head} merged\n`));
      assert.deepEqual(w.host.mergeCalls, []);
      assert.deepEqual(comments(w), []);
    }
  });

  /** The item closed, as GitHub closes it when the pull request that names it is merged. */
  function closed(w: World): World {
    return { ...w, tracker: trackerWith(true) };
  }

  it("is done, exit 0, on an item its merge closed, also when its branch is gone", async () => {
    for (const branch of ["kept", "deleted"]) {
      const w = await approved();
      await start(w);
      if (branch === "deleted") {
        git(w.r.work, "switch", "--quiet", "main");
        git(w.r.work, "merge", "--quiet", "--squash", BRANCH);
        git(w.r.work, "commit", "--quiet", "-m", "Add a greeting");
        git(w.r.work, "push", "--quiet", "origin", "main");
        git(w.r.work, "push", "--quiet", "origin", "--delete", BRANCH);
        git(w.r.work, "branch", "--quiet", "-D", BRANCH);
      }
      const result = await start(closed(w));
      assert.equal(result.code, 0, result.stderr);
      assert.equal(
        result.stdout,
        `Run: item 1 is done: its pull request ${pull(w).url} is merged, with the head ${w.head}\n`,
      );
      assert.equal(result.stderr, "");
    }
  });

  it("looks for the pull request of a closed item where winch close does, not on a branch of this clone", async () => {
    const w = await approved();
    const { work } = w.r;
    // This clone has the item branch as it was before the pull request was opened.
    git(work, "fetch", "--quiet", "origin");
    git(work, "switch", "--quiet", "-c", BRANCH, "origin/main");
    mkdirSync(join(work, ITEM_DIR), { recursive: true });
    writeFileSync(
      join(work, ITEM_DIR, RECORD_FILE),
      serializeRecord({
        ...parseRecord(item[RECORD_FILE] as string),
        pullRequest: null,
      }),
    );
    git(work, "add", "--all");
    git(work, "commit", "--quiet", "-m", "Phase 1");
    git(work, "switch", "--quiet", "main");
    git(work, "merge", "--quiet", "--squash", `origin/${BRANCH}`);
    git(work, "commit", "--quiet", "-m", "Add a greeting");
    git(work, "push", "--quiet", "origin", "main");
    git(work, "push", "--quiet", "origin", "--delete", BRANCH);
    w.host.merge(pull(w).id, MERGE_COMMIT);
    const result = await start(closed(w));
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Run: item 1 is done: its pull request /);
  });

  it("says as before that a closed item is closed, exit 1, unless its own pull request reads merged", async () => {
    const bare = await approved({
      files: { "requirements.md": item["requirements.md"] as string },
    });
    const open = await approved();
    const unread = await approved();
    await start(unread);
    unread.host.fail("state");
    const none = await approved({
      files: {
        ...item,
        [RECORD_FILE]: serializeRecord({
          ...parseRecord(item[RECORD_FILE] as string),
          pullRequest: null,
        }),
      },
    });
    const other = await approved({
      files: {
        ...item,
        [RECORD_FILE]: serializeRecord({
          ...parseRecord(item[RECORD_FILE] as string),
          item: "2",
        }),
      },
    });
    const release = await approved();
    const fork = await approved();
    for (const w of [none, other, release, fork]) {
      w.host.merge(pull(w).id, MERGE_COMMIT);
    }
    pull(release).base = "release";
    pull(fork).fromFork = true;
    for (const w of [bare, open, unread, none, other, release, fork]) {
      const result = await start(closed(w));
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "winch run: item 1 is closed\n");
    }
  });
});

describe("what only GitHub answers to a merge (#68)", () => {
  // Made up after GitHub's reference (REST "Merge a pull request"); none was captured.
  const HEAD = "8e4b1d7a2c6f3095b8d0e1f2a3b4c5d6e7f80912";
  const TOKEN = "test-token-not-real";
  const TEXT = { title: "Add a greeting (#7)", message: "Item 1, merged." };

  function gitHub(status: number, body: unknown) {
    const player = new RecordedFetch(
      [
        {
          request: {
            method: "PUT",
            path: "/repos/acme/widgets/pulls/7/merge",
            body: {
              sha: HEAD,
              merge_method: "squash",
              commit_title: TEXT.title,
              commit_message: TEXT.message,
            },
          },
          response: { status, body },
        },
      ],
      { apiUrl: "https://api.github.com", token: TOKEN },
    );
    return new GitHubHost({
      owner: "acme",
      repo: "widgets",
      env: { GITHUB_TOKEN: TOKEN },
      fetch: player.fetch,
    }).mergePullRequest("7", HEAD, TEXT);
  }

  it("takes no other answer for a merge or a refusal", async () => {
    const cases: [number, unknown, RegExp][] = [
      [200, { merged: false, message: "x" }, /does not say .* is merged$/],
      [200, undefined, /does not say .* is merged$/],
      [202, {}, /does not say .* is merged$/],
      [403, { message: "Forbidden" }, /answered 403 .*: Forbidden$/],
      [422, { message: "Validation failed" }, /answered 422 /],
      [502, undefined, /answered 502 /],
    ];
    for (const [status, body, message] of cases) {
      await assert.rejects(gitHub(status, body), (error: unknown) => {
        assert.ok(error instanceof HostError);
        assert.equal(error.kind, "failed");
        assert.match(error.message, message);
        return true;
      });
    }
  });

  it("takes only true and false for an answer about the bypass, and only one about this pull request", async () => {
    const ask = (pullRequest: unknown) => {
      const player = new RecordedFetch(
        [
          {
            request: { method: "POST", path: "/graphql", check: () => {} },
            response: {
              status: 200,
              body: { data: { repository: { pullRequest } } },
            },
          },
        ],
        { apiUrl: "https://api.github.com", token: TOKEN },
      );
      return new GitHubHost({
        owner: "acme",
        repo: "widgets",
        env: { GITHUB_TOKEN: TOKEN },
        fetch: player.fetch,
      }).mayBypassRules("7");
    };
    for (const value of ["false", 0, null, undefined]) {
      assert.equal(
        await ask({ number: 7, viewerCanMergeAsAdmin: value }),
        null,
      );
    }
    for (const other of [null, { number: 8, viewerCanMergeAsAdmin: false }]) {
      await assert.rejects(
        ask(other),
        (error: unknown) =>
          error instanceof HostError && error.kind === "failed",
      );
    }
  });

  it("sends nothing for an identifier that is no number", async () => {
    const player = new RecordedFetch([], {
      apiUrl: "https://api.github.com",
      token: TOKEN,
    });
    const gh = new GitHubHost({
      owner: "acme",
      repo: "widgets",
      env: { GITHUB_TOKEN: TOKEN },
      fetch: player.fetch,
    });
    for (const id of ["no-such-pull", "7/../8", ""]) {
      await assert.rejects(
        gh.mergePullRequest(id, HEAD, TEXT),
        (error: unknown) =>
          error instanceof HostError &&
          error.kind === "not-found" &&
          /identifiers here are numbers$/.test(error.message),
      );
    }
    assert.deepEqual(player.sent, []);
  });

  it("sends an item title with a closing keyword as a commit title that closes nothing", async () => {
    const text = mergeText("Fixes #12 in the parser", "1", HEAD, {
      id: "7",
      url: "https://github.com/acme/widgets/pull/7",
      metricsComment: null,
      openedEvent: null,
      reviewComments: [],
    });
    const player = new RecordedFetch(
      [
        {
          request: {
            method: "PUT",
            path: "/repos/acme/widgets/pulls/7/merge",
            body: {
              sha: HEAD,
              merge_method: "squash",
              commit_title: '"Fixes" #12 in the parser (#7)',
              commit_message: text.message,
            },
          },
          response: { status: 200, body: { merged: true } },
        },
      ],
      { apiUrl: "https://api.github.com", token: TOKEN },
    );
    const answer = await new GitHubHost({
      owner: "acme",
      repo: "widgets",
      env: { GITHUB_TOKEN: TOKEN },
      fetch: player.fetch,
    }).mergePullRequest("7", HEAD, text);
    assert.deepEqual(answer, { kind: "merged" });
    player.assertDone();
  });

  it("gives a refusal without words words of its own", async () => {
    assert.deepEqual(await gitHub(405, undefined), {
      kind: "refused",
      said: "GitHub answered 405 without a message",
    });
  });
});

describe("what the walk of the stations keeps from the merge (#68)", () => {
  /** A session cut down to what `settleMerge` reads, on the approved commit. */
  async function settled(files: Record<string, string>) {
    const w = await approved({ files });
    const session = {
      repoDir: w.r.origin,
      env: envWith(w.agent.bin),
      tip: w.head,
      itemDir: ITEM_DIR,
      record: parseRecord(item[RECORD_FILE] as string),
      item: { ref: "1", signals: [] as string[] },
      tracker: w.tracker,
      host: w.host as CodeHost,
      loaded: {
        setup: {
          merge: "auto",
          personMerges: [],
          reviewer: { identity: REVIEWER },
        },
        ref: "origin/main",
        commit: git(w.r.origin, "rev-parse", "refs/heads/main"),
      },
    } as unknown as ItemSession;
    const io = { stdout: () => {}, stderr: () => {} };
    return { w, end: await settleMerge(session, true, io) };
  }

  it("is a missing condition of its own: a plan with open questions, and a head without a plan", async () => {
    const { "plan.md": _, ...without } = item;
    for (const [files, line, said] of [
      [
        changed("plan.md", (text) =>
          text.replace(
            "## Open questions\n\nnone",
            "## Open questions\n\n- How long?",
          ),
        ),
        "not merged: something is open for a person",
        /Something is open for a person: plan\.md has open questions\./,
      ],
      [
        without,
        "not merged: something is not checked; something is open for a person",
        /Something is not checked: plan\.md is not on this head/,
      ],
    ] as const) {
      const { w, end } = await settled(files);
      assert.deepEqual(end, { code: 0, line });
      assertNotAsked(w);
      assert.match(comments(w)[0] ?? "", said);
    }
  });
});

/**
 * Stages a submodule at `path` in the clone `dir`, at `commit`, with `ignore = all` in
 * `.gitmodules`, which hides it from a plain `git diff`. The empty directory is what a clone has
 * there; without it `git add --all` would take the submodule out again.
 */
function stageHiddenSubmodule(dir: string, path: string, commit: string): void {
  writeFile(
    join(dir, ".gitmodules"),
    `[submodule "hidden"]\n\tpath = ${path}\n\turl = https://host.example/hidden\n\tignore = all\n`,
  );
  mkdirSync(join(dir, path), { recursive: true });
  git(dir, "add", ".gitmodules");
  git(dir, "update-index", "--add", "--cacheinfo", `160000,${commit},${path}`);
}

describe("a person merges the paths the setup names (#177)", () => {
  const LIST = [".winch/", "templates/", "CODEOWNERS", "package.json"];
  const SETUP = `${BINDING}merge: auto\nperson-merges: [${LIST.join(", ")}]\n`;
  const BASE = {
    "templates/winch.yml": "name: winch\n",
    "package.json": '{ "version": "1.0.0" }\n',
    "other/keep.txt": "kept\n",
  };
  const LINE = /^Merge: not merged: a person merges this change$/m;
  const said = (touched: string) =>
    `A person merges this change: it touches ${touched}, which person-merges in .winch/setup.yaml on the default branch lists. It never holds for such a change, so winch does not merge it: a person looks at it and merges.`;

  const cases: [string, (dir: string) => void, string, readonly string[]][] = [
    [
      "a changed file below templates/",
      (dir) => writeFile(join(dir, "templates/winch.yml"), "name: other\n"),
      "templates/",
      ["winch.yml"],
    ],
    [
      "a new codeowners",
      (dir) => writeFile(join(dir, "codeowners"), "* @someone\n"),
      "CODEOWNERS",
      ["codeowners"],
    ],
    [
      "a changed package.json",
      (dir) =>
        writeFile(
          join(dir, "package.json"),
          '{ "version": "1.0.0", "x": 1 }\n',
        ),
      "package.json",
      [],
    ],
    [
      "a deleted package.json",
      (dir) => rmSync(join(dir, "package.json")),
      "package.json",
      [],
    ],
    [
      "a file renamed out of templates/",
      (dir) => {
        mkdirSync(join(dir, "moved"));
        renameSync(
          join(dir, "templates/winch.yml"),
          join(dir, "moved/renamed-away.yml"),
        );
      },
      "templates/",
      ["renamed-away", "moved/"],
    ],
    [
      "a change of two entries",
      (dir) => {
        writeFile(join(dir, "package.json"), '{ "version": "2.0.0" }\n');
        writeFile(join(dir, "templates/winch.yml"), "name: two\n");
      },
      "templates/, package.json",
      ["winch.yml"],
    ],
    [
      "a new submodule below templates/ that .gitmodules hides",
      (dir) => stageHiddenSubmodule(dir, "templates/sub", "1".repeat(40)),
      "templates/",
      ["templates/sub", ".gitmodules"],
    ],
    [
      "a moved commit of a submodule that the default branch has and hides",
      (dir) => {
        stageHiddenSubmodule(dir, "templates/sub", "1".repeat(40));
        git(dir, "commit", "--quiet", "-m", "Add a submodule");
        git(dir, "push", "--quiet", "origin", "HEAD:main");
        stageHiddenSubmodule(dir, "templates/sub", "2".repeat(40));
      },
      "templates/",
      ["templates/sub", ".gitmodules"],
    ],
  ];

  for (const [name, edit, touched, paths] of cases) {
    it(`is not merged for ${name}: one comment names ${touched}, and no path`, async () => {
      const w = await approved({ setup: SETUP, base: BASE, edit });
      for (const _ of [1, 2]) {
        const result = await start(w);
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, DONE);
        assert.match(result.stdout, LINE);
      }
      assertNotAsked(w);
      assert.equal(comments(w).length, 1);
      const [comment] = comments(w);
      assert.ok(comment?.includes(said(touched)), comment);
      for (const path of paths) assert.ok(!comment?.includes(path), path);
      assert.ok(comment?.includes(w.head));
    });
  }

  it("names every entry that covers one changed path, in the setup's order, and an entry written twice once", async () => {
    const w = await approved({
      setup: `${BINDING}merge: auto\nperson-merges: [docs/, docs/CODEOWNERS, docs/]\n`,
      edit: (dir) => writeFile(join(dir, "docs/CODEOWNERS"), "* @someone\n"),
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, LINE);
    assertNotAsked(w);
    assert.equal(comments(w).length, 1);
    const [comment] = comments(w);
    assert.ok(comment?.includes(said("docs/, docs/CODEOWNERS")), comment);
  });

  it("merges a new templates2/x, though the item's own folder below .winch/ changes too", async () => {
    const w = await approved({
      setup: SETUP,
      base: BASE,
      edit: (dir) => writeFile(join(dir, "templates2/x"), "x\n"),
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.ok(result.stdout.endsWith(`\nMerge: ${w.head} merged\n`));
    assert.deepEqual(comments(w), []);
  });

  it("merges a change of templates/ and of package.json when the key is left out", async () => {
    const w = await approved({
      base: BASE,
      edit: (dir) => {
        writeFile(join(dir, "templates/winch.yml"), "name: other\n");
        writeFile(join(dir, "package.json"), '{ "version": "3.0.0" }\n');
      },
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(comments(w), []);
  });

  it("merges nothing and exits 1 when git cannot compare the change", async () => {
    const w = await approved({ setup: SETUP, base: BASE });
    const asked: string[] = [];
    for (const operation of ["mayBypassRules", "requiredChecks"] as const) {
      w.host[operation] = async () => {
        asked.push(operation);
        throw new Error(`${operation} was asked`);
      };
    }
    const session = {
      repoDir: w.r.origin,
      env: envWith(w.agent.bin),
      tip: w.head,
      itemDir: ITEM_DIR,
      record: parseRecord(item[RECORD_FILE] as string),
      item: { ref: "1", signals: [] as string[] },
      tracker: w.tracker,
      host: w.host as CodeHost,
      loaded: {
        setup: {
          merge: "auto",
          personMerges: LIST.map((entry) => ({
            entry,
            path: entry.replace(/\/$/, ""),
          })),
          reviewer: { identity: REVIEWER },
        },
        ref: "origin/main",
        commit: "e".repeat(40),
      },
    } as unknown as ItemSession;
    let stderr = "";
    const end = await settleMerge(session, true, {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    });
    assert.deepEqual(end, { code: 1, line: null });
    assert.deepEqual(
      asked,
      [],
      "the host was asked before the change was read",
    );
    assert.match(stderr, /cannot find where .* leaves the default branch/);
    assertNotAsked(w);
  });
});

describe("a person merges a change of a submodule (#186)", () => {
  const LINE = /^Merge: not merged: a person merges this change$/m;
  const SUBMODULE =
    "A person merges this change: it adds, moves or removes a submodule, and the review sees only the commit a submodule names, not what that commit holds. It never holds for such a change, so winch does not merge it: a person looks at what the submodule brings in and merges.";
  const PERSON =
    "A person merges this change: it touches templates/, which person-merges in .winch/setup.yaml on the default branch lists. It never holds for such a change, so winch does not merge it: a person looks at it and merges.";
  const ONE = "1".repeat(40);
  const TWO = "2".repeat(40);

  /** The submodule `lib` on the default branch, hidden; the clone's branch holds it too. */
  const onMain = (dir: string, path = "lib") => {
    stageHiddenSubmodule(dir, path, ONE);
    git(dir, "commit", "--quiet", "-m", "A submodule on main");
    git(dir, "push", "--quiet", "origin", "HEAD:main");
  };

  async function held(
    edit: (dir: string) => void,
    base?: Record<string, string>,
  ): Promise<World> {
    const w = await approved({ edit, base });
    for (const _ of [1, 2]) {
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, DONE);
      assert.match(result.stdout, LINE);
    }
    assertNotAsked(w);
    assert.equal(comments(w).length, 1);
    assert.equal(comments(w)[0]?.includes(SUBMODULE), true, comments(w)[0]);
    assert.ok(
      !comments(w)[0]?.includes("lib"),
      "the path stands in the comment",
    );
    assert.ok(!comments(w)[0]?.includes("vendor"));
    return w;
  }

  const cases: [string, (dir: string) => void, Record<string, string>?][] = [
    ["a new submodule", (dir) => stageHiddenSubmodule(dir, "vendor/lib", ONE)],
    [
      "a submodule moved to another commit",
      (dir) => {
        onMain(dir, "vendor/lib");
        stageHiddenSubmodule(dir, "vendor/lib", TWO);
      },
    ],
    [
      "a removed submodule",
      (dir) => {
        onMain(dir, "vendor/lib");
        git(dir, "rm", "--quiet", "--cached", "vendor/lib");
        git(dir, "rm", "--quiet", "--cached", ".gitmodules");
        rmSync(join(dir, "vendor"), { recursive: true, force: true });
        rmSync(join(dir, ".gitmodules"));
      },
    ],
    [
      "a submodule replaced by a file",
      (dir) => {
        onMain(dir, "vendor/lib");
        git(dir, "rm", "--quiet", "--cached", "vendor/lib");
        rmSync(join(dir, "vendor"), { recursive: true, force: true });
        writeFile(join(dir, "vendor/lib"), "now a file\n");
      },
    ],
    [
      "a file replaced by a submodule",
      (dir) => {
        rmSync(join(dir, "vendor"), { recursive: true, force: true });
        stageHiddenSubmodule(dir, "vendor", ONE);
      },
      { vendor: "a file\n" },
    ],
  ];

  for (const [name, edit, base] of cases) {
    it(`is not merged for ${name} that is hidden: one comment, no path`, async () => {
      await held(edit, base);
    });
  }

  it("merges a change beside a submodule that the default branch holds and the item does not touch", async () => {
    const w = await approved({
      edit: (dir) => {
        onMain(dir);
        writeFile(join(dir, "other/new.txt"), "new\n");
      },
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(comments(w), []);
  });

  it("merges a change beside a submodule that only the default branch moved after the branch was cut", async () => {
    const w = await approved({
      edit: (dir) => {
        onMain(dir);
        git(dir, "switch", "--quiet", "-c", "elsewhere");
        stageHiddenSubmodule(dir, "lib", TWO);
        git(dir, "commit", "--quiet", "-m", "Move it on main only");
        git(dir, "push", "--quiet", "origin", "elsewhere:main");
        git(dir, "switch", "--quiet", BRANCH);
        writeFile(join(dir, "other/new.txt"), "new\n");
      },
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(comments(w), []);
  });

  it("gives both texts in one comment, the one of person-merges first, for a submodule below its path", async () => {
    const w = await approved({
      setup: `${BINDING}merge: auto\nperson-merges: [templates/]\n`,
      base: { "templates/winch.yml": "name: winch\n" },
      edit: (dir) => stageHiddenSubmodule(dir, "templates/sub", ONE),
    });
    for (const _ of [1, 2]) {
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, LINE);
    }
    assertNotAsked(w);
    assert.equal(comments(w).length, 1);
    assert.ok(
      comments(w)[0]?.includes(`${PERSON} ${SUBMODULE}`),
      comments(w)[0],
    );
    assert.ok(!comments(w)[0]?.includes("templates/sub"));
  });

  it("merges nothing, writes no comment and exits 1 when git cannot compare, with no person-merges", async () => {
    const w = await approved();
    const session = {
      repoDir: w.r.origin,
      env: envWith(w.agent.bin),
      tip: w.head,
      itemDir: ITEM_DIR,
      record: parseRecord(item[RECORD_FILE] as string),
      item: { ref: "1", signals: [] as string[] },
      tracker: w.tracker,
      host: w.host as CodeHost,
      loaded: {
        setup: {
          merge: "auto",
          personMerges: [],
          reviewer: { identity: REVIEWER },
        },
        ref: "origin/main",
        commit: "e".repeat(40),
      },
    } as unknown as ItemSession;
    let stderr = "";
    const end = await settleMerge(session, true, {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    });
    assert.deepEqual(end, { code: 1, line: null });
    assert.match(stderr, /cannot find where .* leaves the default branch/);
    assert.deepEqual(comments(w), []);
    assertNotAsked(w);
  });

  it("says with merge manual what it said before: a person merges, and nothing of a submodule", async () => {
    const w = await approved({
      setup: `${BINDING}merge: manual\n`,
      edit: (dir) => stageHiddenSubmodule(dir, "vendor/lib", ONE),
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Merge: a person merges \(merge: manual\)$/m);
    assertNotAsked(w);
    assert.equal(comments(w).length, 1);
    assert.match(comments(w)[0] ?? "", /A person merges\n/);
    assert.ok(!comments(w)[0]?.includes("submodule"));
  });

  it("is not merged for a new submodule in the item's own folder", async () => {
    await held((dir) => stageHiddenSubmodule(dir, `${ITEM_DIR}/lib`, ONE));
  });

  /**
   * A criss-cross history (#188): `lib` at ONE on the default branch (R); B changes it with
   * `onB`, A changes another file; the default branch merges A into B, the item branch B into A,
   * then stages `onH`. `git merge-base` names A here, and `--all` names A and B.
   */
  function crissCross(
    dir: string,
    onB: (dir: string) => void,
    onH: (dir: string) => void,
  ): void {
    const second = Math.floor(Date.now() / 1000);
    const at = (offset: number, ...args: string[]) => {
      const date = `${second + offset} +0000`;
      execFileSync("git", args, {
        cwd: dir,
        env: { ...gitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
        stdio: ["ignore", "pipe", "pipe"],
      });
    };
    stageHiddenSubmodule(dir, "lib", ONE);
    at(1, "commit", "--quiet", "-m", "R");
    git(dir, "switch", "--quiet", "-c", "b");
    onB(dir);
    at(2, "commit", "--quiet", "-m", "B");
    git(dir, "switch", "--quiet", "-c", "a", BRANCH);
    writeFile(join(dir, "other/a.txt"), "a\n");
    git(dir, "add", "other/a.txt");
    at(3, "commit", "--quiet", "-m", "A");
    git(dir, "switch", "--quiet", "-c", "m", "b");
    at(4, "merge", "--quiet", "--no-edit", "a");
    git(dir, "push", "--quiet", "origin", "m:main");
    git(dir, "switch", "--quiet", "-C", BRANCH, "a");
    at(5, "merge", "--quiet", "--no-commit", "b");
    onH(dir);
    at(6, "commit", "--quiet", "-m", "H: merge b");
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFile(join(dir, "other/c.txt"), "c\n");
    assert.equal(
      git(dir, "merge-base", "m", BRANCH),
      git(dir, "rev-parse", "a"),
    );
    assert.equal(
      git(dir, "merge-base", "--all", "m", BRANCH).split("\n").length,
      2,
    );
  }

  it("is not merged on a criss-cross history when the merge would add a submodule that one merge base hides", async () => {
    await held((dir) =>
      crissCross(
        dir,
        (d) => git(d, "rm", "--quiet", "--cached", "lib"),
        (d) =>
          git(d, "update-index", "--add", "--cacheinfo", `160000,${ONE},lib`),
      ),
    );
  });

  it("merges on a criss-cross history when the merge would add only an ordinary file, though one merge base shows the submodule moved", async () => {
    const w = await approved({
      edit: (dir) =>
        crissCross(
          dir,
          (d) => stageHiddenSubmodule(d, "lib", TWO),
          () => {},
        ),
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(comments(w), []);
  });

  it("merges an ordinary file whose name reads as the start of a submodule's entry", async () => {
    const w = await approved({
      edit: (dir) => writeFile(join(dir, ":160000 100644 notes"), "notes\n"),
    });
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(comments(w), []);
  });

  /** The merge's session at the default branch's commit on origin, with `env` for git. */
  function sessionOf(w: World, env: Record<string, string | undefined>) {
    return {
      repoDir: w.r.origin,
      env,
      tip: w.head,
      itemDir: ITEM_DIR,
      record: parseRecord(item[RECORD_FILE] as string),
      item: { ref: "1", signals: [] as string[] },
      tracker: w.tracker,
      host: w.host as CodeHost,
      loaded: {
        setup: {
          merge: "auto",
          personMerges: [],
          reviewer: { identity: REVIEWER },
        },
        ref: "origin/main",
        commit: git(w.r.origin, "rev-parse", "refs/heads/main"),
      },
    } as unknown as ItemSession;
  }

  async function settledWith(session: ItemSession) {
    let stderr = "";
    const end = await settleMerge(session, true, {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    });
    return { end, stderr };
  }

  it("merges nothing, writes no comment and exits 1 when the merge into the default branch conflicts", async () => {
    const w = await approved({
      base: { "other/both.txt": "base\n" },
      edit: (dir) => {
        git(dir, "switch", "--quiet", "-c", "elsewhere");
        writeFile(join(dir, "other/both.txt"), "main\n");
        git(dir, "add", "other/both.txt");
        git(dir, "commit", "--quiet", "-m", "Change it on main");
        git(dir, "push", "--quiet", "origin", "elsewhere:main");
        git(dir, "switch", "--quiet", BRANCH);
        writeFile(join(dir, "other/both.txt"), "item\n");
      },
    });
    const { end, stderr } = await settledWith(
      sessionOf(w, envWith(w.agent.bin)),
    );
    assert.deepEqual(end, { code: 1, line: null });
    assert.match(stderr, /conflicts/);
    assert.deepEqual(comments(w), []);
    assertNotAsked(w);
  });

  it("merges nothing, writes no comment and exits 1 when git merge-tree fails", async () => {
    const w = await approved({
      edit: (dir) => stageHiddenSubmodule(dir, "vendor/lib", ONE),
    });
    const bin = mkdtempSync(join(w.r.root, "failgit-"));
    writeFileSync(
      join(bin, "git"),
      '#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = merge-tree ]; then\n    echo "merge-tree stand-in fails" >&2\n    exit 128\n  fi\ndone\nPATH=$(printf %s "$PATH" | cut -d: -f2-) exec git "$@"\n',
      { mode: 0o755 },
    );
    const env = envWith(w.agent.bin);
    const { end, stderr } = await settledWith(
      sessionOf(w, { ...env, PATH: `${bin}:${env.PATH}` }),
    );
    assert.deepEqual(end, { code: 1, line: null });
    assert.match(stderr, /git merge-tree --write-tree failed/);
    assert.match(stderr, /merge-tree stand-in fails/);
    assert.deepEqual(comments(w), []);
    assertNotAsked(w);
  });
});

describe("the required checks that have not reported, and --wait-checks (#176)", () => {
  const WAITS = (head: string, what: string) =>
    `Run: item 1 waits: the required checks of ${head} are not finished: ${what}\n`;
  const signals = async (w: World) => (await w.tracker.read("1")).signals;

  it("names a required check that has not reported in the one comment, with no call of the merge, without the option", async () => {
    const w = await approved();
    w.host.requiredNames = ["check", "e2e"];
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assertNotAsked(w);
    assert.match(
      result.stdout,
      /^Merge: not merged: the required checks are not green$/m,
    );
    assert.equal(comments(w).length, 1);
    assert.match(
      comments(w)[0] ?? "",
      /The required checks are not green: e2e \(has not reported\)\./,
    );
  });

  it("with --wait-checks exits 6 for a running required check, writing nothing, and merges once it is green", async () => {
    const w = await approved({ checks: [{ conclusion: "pending" }] });
    const before = await signals(w);
    const result = await start(w, true, ["--wait-checks"]);
    assert.equal(result.code, 6, result.stderr);
    assert.ok(
      result.stdout.includes(WAITS(w.head, "check is still running")),
      result.stdout,
    );
    assert.doesNotMatch(result.stdout, /is done/);
    assertNotAsked(w);
    assert.deepEqual(comments(w), []);
    assert.deepEqual(await signals(w), before);
    check(w);
    const again = await start(w, true, ["--wait-checks"]);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.equal(w.host.mergeCalls.length, 1);
  });

  it("with --wait-checks exits 6 for a required check that has not reported beside a green one, the names sorted", async () => {
    const w = await approved();
    w.host.requiredNames = ["zeta", "check", "alpha"];
    const before = await signals(w);
    const result = await start(w, true, ["--wait-checks"]);
    assert.equal(result.code, 6, result.stderr);
    assert.ok(
      result.stdout.includes(
        WAITS(w.head, "alpha has not reported; zeta has not reported"),
      ),
      result.stdout,
    );
    assert.doesNotMatch(result.stdout, /is done/);
    assertNotAsked(w);
    assert.deepEqual(comments(w), []);
    assert.deepEqual(await signals(w), before);
    check(w, { name: "alpha" });
    check(w, { name: "zeta" });
    const again = await start(w, true, ["--wait-checks"]);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(mergedHead(w), w.head);
  });

  it("with --wait-checks names a running and an unreported check in the order of their names", async () => {
    const w = await approved({
      checks: [{ name: "m", conclusion: "pending" }],
    });
    w.host.requiredNames = ["m", "a"];
    const result = await start(w, true, ["--wait-checks"]);
    assert.equal(result.code, 6, result.stderr);
    assert.ok(
      result.stdout.includes(
        WAITS(w.head, "a has not reported; m is still running"),
      ),
      result.stdout,
    );
  });

  it("compares a required check name exactly: Check has not reported beside a green check", async () => {
    const w = await approved();
    w.host.requiredNames = ["Check"];
    const waiting = await start(w, true, ["--wait-checks"]);
    assert.equal(waiting.code, 6, waiting.stderr);
    assert.ok(
      waiting.stdout.includes(WAITS(w.head, "Check has not reported")),
      waiting.stdout,
    );
    assertNotAsked(w);
    assert.deepEqual(comments(w), []);
    const plain = await start(w);
    assert.equal(plain.code, 0, plain.stderr);
    assertNotAsked(w);
    assert.equal(comments(w).length, 1);
    assert.match(comments(w)[0] ?? "", /Check \(has not reported\)/);
  });

  const same: [string, () => Promise<World>][] = [
    ["no check is known and none reported", () => approved({ checks: [] })],
    [
      "a failed check stands beside a running one",
      () =>
        approved({
          checks: [
            { name: "a", conclusion: "failure" },
            { name: "b", conclusion: "pending" },
          ],
        }),
    ],
    [
      "the item carries needs-human beside a running check",
      async () => {
        const w = await approved({ checks: [{ conclusion: "pending" }] });
        w.tracker.setSignalBy(
          "1",
          "needs-human",
          ACTOR,
          "2026-12-01T10:00:00Z",
        );
        return w;
      },
    ],
    [
      "the change touches a person-merges entry beside a running check",
      () =>
        approved({
          setup: `${BINDING}merge: auto\nperson-merges: [docs/]\n`,
          checks: [{ conclusion: "pending" }],
          edit: (dir) => writeFile(join(dir, "docs/a.md"), "changed\n"),
        }),
    ],
  ];
  for (const [name, world] of same) {
    it(`with --wait-checks gives what the start gives without it when ${name}: exit 0 and one comment`, async () => {
      const w = await world();
      const result = await start(w, true, ["--wait-checks"]);
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /waits: the required checks/);
      assertNotAsked(w);
      assert.equal(comments(w).length, 1);
    });
  }

  it("with --wait-checks reports the host's refusal as without it: exit 0 and one comment", async () => {
    const w = await approved();
    w.host.mergeRefusal = "Not allowed.";
    const result = await start(w, true, ["--wait-checks"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(w.host.mergeCalls.length, 1);
    assert.equal(comments(w).length, 1);
    assert.match(comments(w)[0] ?? "", /The host refused the merge\n/);
  });

  it("ends the waiting with the next call when the approve was dismissed between two calls", async () => {
    const w = await approved({ checks: [{ conclusion: "pending" }] });
    assert.equal((await start(w, true, ["--wait-checks"])).code, 6);
    w.host.dismissLatestReview(pull(w).id, REVIEWER);
    check(w);
    const next = await start(w, true, ["--wait-checks"]);
    assert.notEqual(next.code, 6, next.stdout);
    assert.doesNotMatch(next.stdout, /waits: the required checks/);
    assertNotAsked(w);
  });

  it("ends the waiting with the next call when needs-human was set between two calls, whatever the checks say", async () => {
    const w = await approved({ checks: [{ conclusion: "pending" }] });
    assert.equal((await start(w, true, ["--wait-checks"])).code, 6);
    w.tracker.setSignalBy("1", "needs-human", ACTOR, "2026-12-01T10:00:00Z");
    const next = await start(w, true);
    assert.equal(next.code, 0, next.stderr);
    assertNotAsked(w);
    assert.equal(comments(w).length, 1);
    assert.match(comments(w)[0] ?? "", /carries the signal needs-human/);
    assert.match(comments(w)[0] ?? "", /2 conditions are missing/);
  });

  it("refuses --wait-checks twice with exit 2 before anything is read, and takes it beside the other options", async () => {
    const w = await approved({ checks: [{ conclusion: "pending" }] });
    const calls: string[] = [];
    w.host = new Proxy(w.host, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.push(String(name));
          return value.apply(target, args);
        };
      },
    });
    for (const args of [
      ["--wait-checks", "--wait-checks"],
      ["--wait-checks", "--until", "review", "--wait-checks"],
      ["--wait-checks", "x"],
    ]) {
      const result = await start(w, true, args);
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.stderr, /^Usage: winch/);
    }
    assert.deepEqual(calls, []);
    const ordered = await start(w, true, [
      "--wait-checks",
      "--until",
      "review",
    ]);
    assert.notEqual(ordered.code, 2, ordered.stderr);
  });

  it("names --wait-checks and exit 6 in the help", async () => {
    let out = "";
    const code = await run(["--help"], {
      stdout: (text) => {
        out += text;
      },
      stderr: () => {},
    });
    assert.equal(code, 0);
    assert.match(out, /winch run <item-ref> --wait-checks/);
    assert.match(out, /--wait-checks takes no value[\s\S]*exits 6/);
  });
});

describe("the text of the merge commit (#176)", () => {
  const MARKERS =
    /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|skip-checks:/i;

  function numberOf(w: World): string | undefined {
    return /(\d+)$/.exec(pull(w).url)?.[1];
  }

  async function mergedWith(title: string, body: string) {
    const w = await approved();
    w.tracker.editTitle("1", title);
    pull(w).body = body;
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.equal(w.host.mergeTexts.length, 1);
    return { w, text: w.host.mergeTexts[0] as MergeText };
  }

  it("sends the item's title with the number and a fixed message, with no skip marker from the title or the body", async () => {
    const { w, text } = await mergedWith(
      "Add a greeting [[Skip CI]]",
      "[skip ci]\n\nskip-checks: true\n",
    );
    assert.equal(text.title, `Add a greeting Skip CI (#${numberOf(w)})`);
    assert.equal(
      text.message,
      `Item 1, merged by winch after the approve of ${w.head}. The description is in the pull request: ${pull(w).url}`,
    );
    assert.doesNotMatch(text.title, MARKERS);
    assert.doesNotMatch(text.message, MARKERS);
  });

  it("leaves the brackets of a title with no skip marker as they are, and takes the item's title, not the pull request's", async () => {
    const w = await approved();
    w.tracker.editTitle("1", "Fix [a] bug");
    pull(w).title = "Edited [skip ci]";
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      w.host.mergeTexts.map(({ title }) => title),
      [`Fix [a] bug (#${numberOf(w)})`],
    );
  });

  it("takes out the brackets for each of the markers, in any letter case", async () => {
    for (const marker of [
      "[skip ci]",
      "[CI skip]",
      "[No Ci]",
      "[skip actions]",
      "[Actions Skip]",
    ]) {
      const { text } = await mergedWith(`Do it ${marker}`, "");
      assert.doesNotMatch(text.title, MARKERS);
      assert.match(text.title, /^Do it [A-Za-z ]+ \(#\d+\)$/);
    }
  });
});

describe("a description changed after the take (#179)", () => {
  const EDIT_AT = "2026-12-02T10:00:00Z";
  const KEEP_AT = "2026-12-02T10:05:00Z";
  const NOT_MERGED =
    /^Merge: not merged: the description changed after the take$/m;
  const FIRST = "### Done when\n\n1. `hello` prints a farewell.";
  const SECOND = "### Done when\n\n1. `hello` prints a goodbye.";

  /** The item's files with an `answers.md` that holds a `keep` for the description `text`. */
  function keepFor(text: string): Record<string, string> {
    return {
      ...item,
      "answers.md": answersText([
        {
          ...descriptionQuestion(text),
          comment: "c1",
          author: "alice",
          at: KEEP_AT,
          text: "keep",
        },
      ]),
    };
  }

  /** Nothing was merged, one comment says why, and it quotes no line of any description. */
  function assertDeclined(w: World, result: { code: number; stdout: string }) {
    assert.equal(result.code, 0);
    assert.match(result.stdout, NOT_MERGED);
    assertNotAsked(w);
    assert.equal(comments(w).length, 1);
    const [said] = comments(w);
    assert.match(said ?? "", /The description changed after the take: /);
    for (const text of ["farewell", "goodbye", "hello", "greeting"]) {
      assert.ok(!said?.includes(text), `the comment quotes ${text}`);
    }
  }

  it("is not merged when the description changed before the start: one comment after two starts", async () => {
    const w = await approved();
    w.tracker.editDescription("1", FIRST, EDIT_AT);
    for (const _ of [1, 2]) {
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assertDeclined(w, result);
    }
  });

  it("is not merged when the description changed while the host is asked for the required checks", async () => {
    const w = await approved();
    const real = w.host.requiredChecks.bind(w.host);
    w.host.requiredChecks = async (...args) => {
      w.tracker.editDescription("1", FIRST, EDIT_AT);
      return real(...args);
    };
    for (const _ of [1, 2]) {
      const result = await start(w);
      assert.equal(result.code, 0, result.stderr);
      assertDeclined(w, result);
    }
  });

  it("is not merged when the change comes while the checks run, and the next start with --wait-checks says so", async () => {
    const w = await approved({ checks: [{ conclusion: "pending" }] });
    const first = await start(w, true, ["--wait-checks"]);
    assert.equal(first.code, 6, first.stderr);
    assertNotAsked(w);
    assert.deepEqual(comments(w), []);
    w.tracker.editDescription("1", FIRST, EDIT_AT);
    check(w);
    const next = await start(w, true, ["--wait-checks"]);
    assertDeclined(w, next);
  });

  it("is merged as before when the description did not change", async () => {
    const w = await approved();
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(comments(w), []);
  });

  it("is merged when a committed keep names the description as it reads now", async () => {
    const w = await approved({ files: keepFor(FIRST) });
    w.tracker.editDescription("1", FIRST, EDIT_AT);
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(comments(w), []);
  });

  it("is not merged when the committed keep names an earlier text", async () => {
    const w = await approved({ files: keepFor(FIRST) });
    w.tracker.editDescription("1", SECOND, EDIT_AT);
    const result = await start(w);
    assertDeclined(w, result);
  });

  it("is merged when requirements.md holds no revision", async () => {
    const w = await approved({
      files: changed("requirements.md", (text) =>
        text.replace(/^- Description revision: .*\n/m, ""),
      ),
    });
    w.tracker.editDescription("1", FIRST, EDIT_AT);
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(mergedHead(w), w.head);
    assert.deepEqual(comments(w), []);
  });

  it("merges nothing, writes nothing and exits 1 when the item cannot be read again", async () => {
    const w = await approved();
    const real = w.tracker.read.bind(w.tracker);
    let reads = 0;
    w.tracker.read = async (ref) => {
      reads += 1;
      if (reads > 1) throw new Error("the tracker is down");
      return real(ref);
    };
    const result = await start(w);
    assert.equal(result.code, 1, result.stdout);
    assert.match(
      result.stderr,
      /who merges .* is not settled: the tracker is down/,
    );
    assertNotAsked(w);
    assert.deepEqual(comments(w), []);
  });

  it("merges nothing, writes nothing and exits 1 when the time of the last edit cannot be read", async () => {
    const w = await approved({ files: keepFor(FIRST) });
    w.tracker.editDescription("1", FIRST, EDIT_AT);
    const real = w.host.requiredChecks.bind(w.host);
    w.host.requiredChecks = async (...args) => {
      w.tracker.editDescription("1", SECOND);
      w.tracker.descriptionEditedAt = async () => {
        throw new Error("no edit time");
      };
      return real(...args);
    };
    const result = await start(w);
    assert.equal(result.code, 1, result.stdout);
    assert.match(
      result.stderr,
      /who merges .* is not settled: the time of the last edit .* no edit time/,
    );
    assertNotAsked(w);
    assert.deepEqual(comments(w), []);
  });

  it("with merge manual says what it said before: a person merges, and nothing is declined for the description", async () => {
    const w = await approved({ setup: `${BINDING}merge: manual\n` });
    w.tracker.editDescription("1", FIRST, EDIT_AT);
    const result = await start(w);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Merge: a person merges \(merge: manual\)$/m);
    assert.doesNotMatch(result.stdout, NOT_MERGED);
    assertNotAsked(w);
    assert.match(comments(w)[0] ?? "", /A person merges\n/);
  });
});
