import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { stampBlock } from "../src/block.ts";
import { renderMarkdown } from "../src/content/markdown.ts";
import type { Verdict } from "../src/host/contract.ts";
import { run } from "../src/main.ts";
import {
  emptyRecord,
  parseRecord,
  RECORD_FILE,
  serializeRecord,
} from "../src/record.ts";
import { advisoryContent, bindingContent } from "../src/review.ts";
import { ACTIONS } from "../src/run.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { type ItemView, locate } from "../src/stations.ts";
import { type AttemptOptions, runStep } from "../src/step.ts";
import { STEPS } from "../src/steps.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { runAgent } from "./helpers/run-agent.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import { type StandIn, standInAgent } from "./helpers/standin-agent.ts";
import {
  ACTOR,
  BRANCH,
  envWith,
  ITEM_DIR,
  seedBranch,
  takenRequirements,
  trackerWith,
} from "./helpers/step-run.ts";

// The binding review on CI (#67): the reviewer's agent without a shell and with the required
// checks as what was run, `winch publish-review` and its guard, and the run that reads the
// verdict from the pull request.

const scratch = mkdtempSync(join(tmpdir(), "winch-review-ci-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const REVIEWER = "winch-reviewer[bot]";
const BINDING = `reviewer:\n  identity: "${REVIEWER}"\n  weight: { ci: binding }\n`;
/** CI as GitHub Actions sets it, with the reviewer's token, which no agent may get. */
const CI_ENV = {
  CI: "true",
  GITHUB_ACTIONS: "true",
  GH_TOKEN: "reviewer-token-not-for-the-agent",
  OPENROUTER_API_KEY: "openrouter-key-for-the-review",
};

function finding(n: number, level: string, title: string): string {
  return `### F${n}. ${level} — ${title} — status: open\n\nWhere: src/app.ts:${n}\nWhat: what ${n}\nEvidence: the required check \`check\` failed: expected 2, got 3\nFix: fix ${n}\n`;
}

function review(verdict: string, findings: readonly string[]): string {
  return `# Review: Add a greeting\n\nVerdict: ${verdict}\n\n## Ran\n\n- required check \`check\` on the head → failure: expected 2, got 3\n\n## Findings\n\n${findings.length === 0 ? "none\n" : findings.join("\n")}`;
}

const REQUEST = review("request-changes", [
  finding(1, "critical", "The sum is off by one"),
  finding(2, "note", "A name could be clearer"),
]);
const APPROVE = review("approve", []);

function reposWith(setup = BINDING): Repos {
  const r = makeRepos({
    [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: ["npm test"]\n${setup}`,
    "src/app.ts": "export const app = 1;\n",
  });
  repos.push(r);
  seedBranch(r, { [`${ITEM_DIR}/requirements.md`]: takenRequirements() });
  return r;
}

function originTip(r: Repos): string {
  return git(r.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

/** Adds a commit with `files` on top of origin's item branch, as another clone would. */
function commitOn(r: Repos, files: Record<string, string>): string {
  const dir = mkdtempSync(join(r.root, "on-branch-"));
  git(r.root, "clone", "--quiet", "--branch", BRANCH, r.origin, dir);
  for (const [path, text] of Object.entries(files)) {
    writeFile(join(dir, path), text);
  }
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "-m", `On ${BRANCH}`);
  git(dir, "push", "--quiet", "origin", BRANCH);
  return git(dir, "rev-parse", "HEAD");
}

/**
 * The item's pull request on a host stand-in that acts as the reviewer, its head the tip of the
 * item branch, and the record that names it on the branch; this clone on the branch.
 */
async function withPull(r: Repos): Promise<{ host: MemoryHost; id: string }> {
  const host = new MemoryHost(REVIEWER);
  const pull = await host.openPullRequest({
    branch: BRANCH,
    base: "main",
    title: "Add a greeting",
    body: { title: "Add a greeting", fields: [], sections: [] },
  });
  commitOn(r, {
    [`${ITEM_DIR}/${RECORD_FILE}`]: serializeRecord({
      ...emptyRecord("1"),
      pullRequest: {
        id: pull.id,
        url: pull.url,
        metricsComment: null,
        openedEvent: null,
        reviewComments: [],
      },
    }),
  });
  host.push(pull.id, originTip(r));
  git(r.work, "fetch", "--quiet", "origin");
  git(
    r.work,
    "switch",
    "--quiet",
    "--no-track",
    "-c",
    BRANCH,
    `origin/${BRANCH}`,
  );
  return { host, id: pull.id };
}

function reviewer(text: string): StandIn {
  return standInAgent(scratch, {
    artifact: "write",
    artifactName: "review.md",
    plan: text,
  });
}

function capture() {
  const out = { stdout: "", stderr: "" };
  return {
    out,
    io: {
      stdout: (text: string) => {
        out.stdout += text;
      },
      stderr: (text: string) => {
        out.stderr += text;
      },
    },
  };
}

/** One attempt of the real `review` row of STEPS on CI. */
async function reviewOnCi(
  r: Repos,
  agent: StandIn,
  host: MemoryHost,
  extra: Record<string, string> = CI_ENV,
  options: AttemptOptions = { round: 1 },
) {
  const { out, io } = capture();
  const code = await runStep(
    "review",
    "1",
    io,
    {
      cwd: r.work,
      env: envWith(agent.bin, extra),
      tracker: () => trackerWith(),
      host: () => host,
      steps: STEPS,
    },
    options,
  );
  return { code, ...out };
}

/** `winch publish-review 1 <file>` in the clone, against the host stand-in. */
async function publish(r: Repos, host: MemoryHost, file: string) {
  const { out, io } = capture();
  const code = await run(["publish-review", "1", file], io, {
    cwd: r.work,
    env: { ...envWith(reviewer(APPROVE).bin), ...CI_ENV },
    host: () => host,
  });
  return { code, ...out };
}

const REVIEW_FILE = `${ITEM_DIR}/review.md`;

function inputOf(agent: StandIn, name: string): string | null {
  const content = agent.record().inputs?.[name];
  return content === undefined
    ? null
    : Buffer.from(content, "base64").toString("utf8");
}

function argsOf(agent: StandIn) {
  const args = agent.record().args;
  return {
    tools: args.flatMap((arg, i) => (args[i - 1] === "--tools" ? [arg] : [])),
    rules: args.flatMap((arg, i) =>
      args[i - 1] === "--allowedTools" ? [arg] : [],
    ),
    prompt: args[1] ?? "",
  };
}

function reviewsOf(host: MemoryHost) {
  return host.pulls[0]?.reviews ?? [];
}

describe("the reviewer's agent on CI (#67)", () => {
  it("gets no shell tool and no reviewer token, and the required checks of the head with the log of a failed one", async () => {
    const r = reposWith();
    const { host, id } = await withPull(r);
    const head = originTip(r);
    host.reportCheck({
      commit: head,
      name: "check",
      conclusion: "failure",
      link: "https://ci.example/runs/check",
      required: true,
      log: "npm test\nnot ok 1 - sums: expected 2, got 3\n",
    });
    host.reportCheck({
      commit: head,
      name: "lint",
      conclusion: "success",
      link: "https://ci.example/runs/lint",
      required: true,
      log: "nothing to see\n",
    });
    const agent = reviewer(REQUEST);
    const result = await reviewOnCi(r, agent, host);
    assert.equal(result.code, 0, result.stderr);

    const seen = argsOf(agent);
    assert.deepEqual(seen.tools, ["Read,Glob,Grep,Edit,Write"]);
    assert.deepEqual(seen.rules, []);
    assert.match(
      seen.prompt,
      /^This attempt runs on CI: you have no shell and run nothing\. What was run is the result of the pull request's required checks in required-checks\.txt; write it under ## Ran\.$/m,
    );
    const env = agent.record().envNames;
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
      assert.ok(!env.includes(name), `${name} reached the reviewer's agent`);
    }
    assert.ok(
      !Object.values(agent.record().env).includes(CI_ENV.GH_TOKEN),
      "the reviewer's token reached the agent under another name",
    );

    const checks = inputOf(agent, "required-checks.txt") ?? "";
    assert.match(
      checks,
      new RegExp(
        `^winch: the required checks of \\S+ on ${head}, the commit this review judges`,
        "m",
      ),
    );
    assert.match(
      checks,
      /^## check\n\nConclusion: failure\nLink: https:\/\/ci\.example\/runs\/check\nLog: the whole log of the run\.\n\n~~~\nnpm test\nnot ok 1 - sums: expected 2, got 3\n~~~$/m,
    );
    // Only a failed check's log is given.
    assert.match(checks, /^## lint\n\nConclusion: success\nLink: \S+$/m);
    assert.doesNotMatch(checks, /nothing to see/);
    assert.match(
      seen.prompt,
      /^- required-checks\.txt: \S+ \(the result of the pull request's required checks for the commit reviewed, as the code host reported it\)$/m,
    );
    // A binding review writes no advisory comment: its verdict is the native review.
    assert.deepEqual(
      host.pulls[0]?.comments.filter((c) =>
        c.body.startsWith("### Code review"),
      ),
      [],
    );
    assert.match(
      result.stdout,
      /^Binding: the verdict request-changes counts once winch publish-review publishes it/m,
    );
    assert.equal(host.pulls[0]?.id, id);
  });

  it("gives an advisory review on CI no shell either, and keeps the shell of a local review", async () => {
    const advisory = reposWith("");
    const onCi = await withPull(advisory);
    const ciAgent = reviewer(APPROVE);
    const ci = await reviewOnCi(advisory, ciAgent, onCi.host);
    assert.equal(ci.code, 0, ci.stderr);
    assert.deepEqual(argsOf(ciAgent).tools, ["Read,Glob,Grep,Edit,Write"]);
    assert.notEqual(inputOf(ciAgent, "required-checks.txt"), null);
    // Advisory: the comment is written, as locally.
    assert.equal(
      onCi.host.pulls[0]?.comments.filter((c) =>
        c.body.startsWith("### Code review"),
      ).length,
      1,
    );

    const local = reposWith();
    const here = await withPull(local);
    const localAgent = reviewer(APPROVE);
    const result = await reviewOnCi(local, localAgent, here.host, {});
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(argsOf(localAgent).tools, [
      "Read,Glob,Grep,Edit,Write,Bash",
    ]);
    assert.equal(inputOf(localAgent, "required-checks.txt"), null);
  });

  it("starts no agent on CI when the host cannot give the required checks", async () => {
    const r = reposWith();
    const { host } = await withPull(r);
    host.fail("checks");
    const agent = reviewer(APPROVE);
    const result = await reviewOnCi(r, agent, host);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /on CI the review is given the required checks of \S+ for [0-9a-f]{40}, and the code host could not give them, so no agent starts/,
    );
    assert.throws(() => agent.record());
  });
});

describe("winch publish-review (#67)", () => {
  it("publishes an approve as a native review for the head, under the reviewer's identity", async () => {
    const r = reposWith();
    const { host } = await withPull(r);
    const head = originTip(r);
    const reviewed = await reviewOnCi(r, reviewer(APPROVE), host);
    assert.equal(reviewed.code, 0, reviewed.stderr);
    // Nothing is committed after an approve: the file is the one the review job hands over.
    assert.equal(originTip(r), head);

    const result = await publish(r, host, REVIEW_FILE);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(
        `^Published: approve of review round 1 on ${head} of \\S+, as winch-reviewer\\[bot\\]$`,
        "m",
      ),
    );
    const [published, ...more] = reviewsOf(host);
    assert.deepEqual(more, []);
    assert.equal(published?.verdict, "approve");
    assert.equal(published?.commit, head);
    assert.equal(published?.author, REVIEWER);
    assert.equal(published?.dismissed, false);
    assert.match(
      published?.body ?? "",
      /\*\*Binding:\*\* the native review of winch-reviewer\\\[bot\\\]/,
    );
    assert.equal(
      (await host.verdictFor(host.pulls[0]?.id ?? "", head, REVIEWER))?.verdict,
      "approve",
    );
  });

  it("publishes a review that names a path of the machine with the path from the repository root (#95)", async () => {
    const r = reposWith();
    const { host } = await withPull(r);
    const head = originTip(r);
    const text = REQUEST.replace(
      "What: what 1",
      `What: ${r.work}/src/app.ts:1`,
    );
    const file = join(r.root, "review.md");
    writeFile(
      file,
      stampBlock(text, [
        ["commit", head],
        ["round", "1"],
        ["profile", '"p"'],
      ]),
    );
    const result = await publish(r, host, file);
    assert.equal(result.code, 0, result.stderr);
    const body = (reviewsOf(host)[0]?.body ?? "").replaceAll("\\", "");
    assert.match(body, /What: src\/app\.ts:1/);
    assert.ok(!body.includes(r.work));
  });

  it("refuses a head that moved after the review and publishes nothing", async () => {
    const r = reposWith();
    const { host, id } = await withPull(r);
    const reviewed = await reviewOnCi(r, reviewer(APPROVE), host);
    assert.equal(reviewed.code, 0, reviewed.stderr);
    const judged = originTip(r);
    const moved = commitOn(r, { "src/app.ts": "export const app = 2;\n" });
    host.push(id, moved);

    const result = await publish(r, host, REVIEW_FILE);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `^winch publish-review: the review judged ${judged}, and the head of \\S+ is ${moved}: the commits since change "src/app\\.ts", outside the item folder; the head moved after the review, so it is not published`,
        "m",
      ),
    );
    assert.deepEqual(reviewsOf(host), []);
  });

  it("refuses an approve on any commit after the one it judged, also one that changes only the item folder", async () => {
    /** The record on origin's item branch with one field changed: still a record the guard reads. */
    const changedRecord = (r: Repos) => {
      const record = parseRecord(
        git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/${RECORD_FILE}`),
      );
      assert.ok(record.pullRequest !== null);
      return serializeRecord({
        ...record,
        pullRequest: { ...record.pullRequest, metricsComment: "9" },
      });
    };
    // review.md and the record are the paths a request for changes may have on top of it: for an
    // approve, they count as any other change.
    for (const path of [
      `${ITEM_DIR}/requirements.md`,
      `${ITEM_DIR}/notes.md`,
      REVIEW_FILE,
      `${ITEM_DIR}/${RECORD_FILE}`,
    ]) {
      const r = reposWith();
      const { host, id } = await withPull(r);
      assert.equal((await reviewOnCi(r, reviewer(APPROVE), host)).code, 0);
      const judged = originTip(r);
      const moved = commitOn(r, {
        [path]: path.endsWith(RECORD_FILE)
          ? changedRecord(r)
          : "Text no review read\n",
      });
      host.push(id, moved);

      const result = await publish(r, host, REVIEW_FILE);
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        new RegExp(
          `^winch publish-review: the review judged ${judged}, and the head of \\S+ is ${moved}: an approve counts only for the commit it judged, and winch commits nothing after one; the head moved after the review, so it is not published, and the next review judges the head$`,
          "m",
        ),
      );
      assert.deepEqual(reviewsOf(host), []);
    }
  });

  it("publishes request-changes over winch's commit of review.md and the record only, and refuses any other change since, also in the item folder", async () => {
    const r = reposWith();
    const { host, id } = await withPull(r);
    const judged = originTip(r);
    assert.equal((await reviewOnCi(r, reviewer(REQUEST), host)).code, 0);
    assert.deepEqual(
      git(r.origin, "diff", "--name-only", judged, originTip(r))
        .split("\n")
        .sort(),
      [`${ITEM_DIR}/${RECORD_FILE}`, REVIEW_FILE].sort(),
    );
    const moved = commitOn(r, {
      [`${ITEM_DIR}/notes.md`]: "Text no review read\n",
    });
    host.push(id, moved);
    const result = await publish(r, host, REVIEW_FILE);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `the review judged ${judged}, and the head of \\S+ is ${moved}: the commits since change "${ITEM_DIR.replaceAll(".", "\\.")}/notes\\.md", which winch does not commit after a request for changes; the head moved after the review`,
      ),
    );
    assert.deepEqual(reviewsOf(host), []);
  });

  it("refuses a pull request whose head is not the tip of the item branch, and publishes nothing", async () => {
    const r = reposWith();
    const { host, id } = await withPull(r);
    assert.equal((await reviewOnCi(r, reviewer(APPROVE), host)).code, 0);
    host.push(id, "e".repeat(40));
    const result = await publish(r, host, REVIEW_FILE);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /the head moved, so the review is not published/,
    );
    assert.deepEqual(reviewsOf(host), []);
  });

  it("dismisses an approve whose head moved while it was published", async () => {
    const r = reposWith();
    const { host, id } = await withPull(r);
    assert.equal((await reviewOnCi(r, reviewer(APPROVE), host)).code, 0);
    const head = originTip(r);
    const submit = host.submitReview.bind(host);
    host.submitReview = async (...args) => {
      const review = await submit(...args);
      host.push(id, "d".repeat(40));
      return review;
    };
    const result = await publish(r, host, REVIEW_FILE);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `^winch publish-review: after the approve on ${head} was published, the head of \\S+ is d{40}, not ${head}; winch dismissed it$`,
        "m",
      ),
    );
    assert.equal(await host.verdictFor(id, head, REVIEWER), null);
    assert.deepEqual(host.dismissals, [
      {
        pullRequestId: id,
        commit: head,
        message: `winch took this review on ${head} back: its head moved while it was published.`,
      },
    ]);
  });

  it("publishes request-changes on the head winch committed it on, listing the open findings with their numbers", async () => {
    const r = reposWith();
    const { host, id } = await withPull(r);
    const judged = originTip(r);
    const reviewed = await reviewOnCi(r, reviewer(REQUEST), host);
    assert.equal(reviewed.code, 0, reviewed.stderr);
    // winch committed review.md and the record on top of the commit judged.
    const head = originTip(r);
    assert.notEqual(head, judged);
    host.push(id, head);

    const result = await publish(r, host, REVIEW_FILE);
    assert.equal(result.code, 0, result.stderr);
    const [published] = reviewsOf(host);
    assert.equal(published?.verdict, "request-changes");
    assert.equal(published?.commit, head);
    const body = published?.body ?? "";
    assert.match(body, /^#### Open findings, by number$/m);
    assert.ok(
      body.includes("F1 — critical — The sum is off by one — open"),
      body,
    );
    assert.ok(
      body.includes("F2 — note — A name could be clearer — open"),
      body,
    );
    assert.ok(body.includes(`**Commit reviewed:** ${judged}`), body);
  });

  it("refuses an approve of a change that touches a reserved place, and never a request for changes", async () => {
    for (const verdict of ["approve", "request-changes"] as const) {
      const r = reposWith();
      commitOn(r, { ".github/workflows/x.yml": "on: push\n" });
      const { host, id } = await withPull(r);
      assert.equal(
        (
          await reviewOnCi(
            r,
            reviewer(verdict === "approve" ? APPROVE : REQUEST),
            host,
          )
        ).code,
        0,
      );
      host.push(id, originTip(r));
      const result = await publish(r, host, REVIEW_FILE);
      if (verdict === "approve") {
        assert.equal(result.code, 1);
        assert.match(
          result.stderr,
          /approve refused for \S+: .*"\.github\/workflows\/x\.yml"/,
        );
        assert.deepEqual(reviewsOf(host), []);
      } else {
        assert.equal(result.code, 0, result.stderr);
        assert.equal(reviewsOf(host)[0]?.verdict, "request-changes");
      }
    }
  });

  it("refuses an approve of a submodule in a reserved place that .gitmodules hides, and gives one to an ordinary change (#177)", async () => {
    const path = ".github/workflows/sub";
    for (const hidden of [true, false]) {
      const r = reposWith();
      const dir = mkdtempSync(join(r.root, "change-"));
      git(r.root, "clone", "--quiet", "--branch", BRANCH, r.origin, dir);
      if (hidden) {
        writeFile(
          join(dir, ".gitmodules"),
          `[submodule "hidden"]\n\tpath = ${path}\n\turl = https://host.example/hidden\n\tignore = all\n`,
        );
        git(
          dir,
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${"1".repeat(40)},${path}`,
        );
        git(dir, "add", ".gitmodules");
      } else {
        writeFile(join(dir, "src/app.ts"), "export const app = 2;\n");
        git(dir, "add", "src/app.ts");
      }
      git(dir, "commit", "--quiet", "-m", "Change");
      git(dir, "push", "--quiet", "origin", BRANCH);
      const { host, id } = await withPull(r);
      const reviewed = await reviewOnCi(r, reviewer(APPROVE), host);
      assert.equal(reviewed.code, 0, reviewed.stderr);
      const head = originTip(r);
      host.push(id, head);
      const result = await publish(r, host, REVIEW_FILE);
      if (hidden) {
        assert.equal(result.code, 1);
        assert.match(
          result.stderr,
          /approve refused for \S+: .*: "\.github\/workflows\/sub"$/m,
        );
        assert.deepEqual(reviewsOf(host), []);
      } else {
        assert.equal(result.code, 0, result.stderr);
        assert.equal(
          await host.verdictFor(id, head, REVIEWER).then((v) => v?.verdict),
          "approve",
        );
      }
    }
  });

  it("refuses off CI, with an advisory setup, and for a file winch did not stamp", async () => {
    const r = reposWith();
    const { host } = await withPull(r);
    writeFile(join(r.work, REVIEW_FILE), APPROVE);
    const unstamped = await publish(r, host, REVIEW_FILE);
    assert.equal(unstamped.code, 1);
    assert.match(
      unstamped.stderr,
      /is not a review\.md winch stamped and checked/,
    );

    const { out, io } = capture();
    const local = await run(["publish-review", "1", REVIEW_FILE], io, {
      cwd: r.work,
      env: envWith(reviewer(APPROVE).bin),
      host: () => host,
    });
    assert.equal(local, 1);
    assert.match(out.stderr, /winch publishes a binding review only on CI/);

    const advisory = reposWith("");
    const other = await withPull(advisory);
    const refused = await publish(advisory, other.host, REVIEW_FILE);
    assert.equal(refused.code, 1);
    assert.match(
      refused.stderr,
      /reviewer\.weight\.ci in \.winch\/setup\.yaml .* is not binding/,
    );
    assert.deepEqual([...reviewsOf(host), ...reviewsOf(other.host)], []);
  });
});

describe("the review's text without mentions (#67)", () => {
  const text = stampBlock(
    review("request-changes", [
      finding(1, "critical", "Ask @someone about it"),
    ]),
    [
      ["commit", "c".repeat(40)],
      ["round", "1"],
      ["profile", '"or-review"'],
    ],
  );
  const input = {
    item: "1",
    round: 1,
    verdict: "request-changes",
    commit: "c".repeat(40),
    review: Buffer.from(text),
    path: REVIEW_FILE,
    whole: REVIEW_FILE,
  };

  it("renders an agent's @someone in the advisory comment and the binding review's body without a mention", () => {
    for (const body of [
      renderMarkdown(advisoryContent(input, () => true)),
      renderMarkdown(
        bindingContent(
          { ...input, identity: REVIEWER, head: "c".repeat(40) },
          () => true,
        ),
      ),
    ]) {
      // In the review's text and in the list of open findings alike.
      assert.equal(body.split("<span>@</span>someone").length, 3, body);
      assert.doesNotMatch(body, /(^|[^>])@someone/m);
    }
  });
});

describe("the open findings by number (#67)", () => {
  it("lists each open and upheld finding of a later round, and no fixed or withdrawn one, in both bodies", () => {
    const later = (n: number, level: string, title: string, status: string) =>
      finding(n, level, title).replace("status: open", `status: ${status}`);
    const text = stampBlock(
      review("request-changes", [
        later(1, "critical", "The sum is off by one", "upheld"),
        later(2, "critical", "The total skips the tax", "fixed"),
        later(3, "note", "A name could be clearer", "withdrawn"),
        finding(4, "critical", "The cart forgets an item"),
      ]),
      [
        ["commit", "c".repeat(40)],
        ["round", "2"],
        ["profile", '"or-review"'],
      ],
    );
    const input = {
      item: "1",
      round: 2,
      verdict: "request-changes",
      commit: "c".repeat(40),
      review: Buffer.from(text),
      path: REVIEW_FILE,
      whole: REVIEW_FILE,
    };
    for (const content of [
      advisoryContent(input, () => true),
      bindingContent(
        { ...input, identity: REVIEWER, head: "c".repeat(40) },
        () => true,
      ),
    ]) {
      const open = content.sections.find(
        (section) => section.heading === "Open findings, by number",
      );
      assert.deepEqual(open?.lines, [
        "F1 — critical — The sum is off by one — upheld",
        "F4 — critical — The cart forgets an item — open",
      ]);
    }
  });
});

/** `winch run 1` on CI with the real steps and actions, against these stand-ins. */
async function runOnCi(
  r: Repos,
  agent: ReturnType<typeof runAgent>,
  host: MemoryHost,
  options: string[] = [],
) {
  const { out, io } = capture();
  // The pause takes no time and is recorded: a test that waits for a head asks for it here.
  const pauses: number[] = [];
  const code = await run(["run", "1", ...options], io, {
    cwd: r.work,
    env: envWith(agent.bin, CI_ENV),
    tracker: () => tracker,
    host: () => host,
    steps: STEPS,
    actions: ACTIONS,
    pause: async (ms: number) => {
      pauses.push(ms);
    },
  });
  return { code, pauses, ...out };
}

const tracker = trackerWith();

describe("a binding run reads the verdict from the pull request (#67)", () => {
  function runRepos(rounds = 3): Repos {
    const r = makeRepos({
      [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: ["true"]\nlimits: { rounds: ${rounds}, fix-attempts: 2 }\n${BINDING}`,
    });
    repos.push(r);
    return r;
  }

  /**
   * A host stand-in whose pull request's head is the tip of the item branch on origin whenever it
   * is read, as on GitHub, until `frozen` is set; then it stays where it was.
   */
  function followingHost(r: Repos) {
    const host = new MemoryHost(REVIEWER);
    host.headOf = () => originTip(r);
    const control = { frozen: false };
    const state = host.pullRequestState.bind(host);
    host.pullRequestState = async (id) => {
      if (!control.frozen) host.push(id, originTip(r));
      return state(id);
    };
    return { host, control };
  }

  /** The next job's checkout on CI: without the review.md an approve left uncommitted. */
  function freshCheckout(r: Repos): void {
    rmSync(join(r.work, REVIEW_FILE));
  }

  function reviewsSeen(agent: ReturnType<typeof runAgent>): number {
    return agent.seen().filter((s) => s.step === "review").length;
  }

  it("waits after an approve in review.md, and ends as done only on the native approve of the head", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: APPROVE }],
    });
    const first = await runOnCi(r, agent, host);
    assert.equal(first.code, 0, first.stderr);
    assert.match(
      first.stdout,
      /^Run: item 1 waits: review round 1 says approve in review\.md, which counts once winch publish-review publishes it as a native review of the pull request$/m,
    );
    assert.doesNotMatch(first.stdout, /is done/);
    const id = host.pulls[0]?.id ?? "";
    const head = originTip(r);
    // The pull request's head follows its branch, as on GitHub.
    host.push(id, head);

    // review.md says approve, and no native review stands: the run does not end as done. winch
    // commits nothing after an approve, so a run before the publishing job knows of no verdict
    // and reviews the head again (docs/architecture.md, "The binding review on CI"; keeping the
    // verdict between the two jobs is #76's).
    assert.equal(reviewsSeen(agent), 1);
    const again = await runOnCi(r, agent, host);
    assert.doesNotMatch(again.stdout, /is done/);
    assert.match(again.stdout, /^Run: item 1 waits: /m);
    assert.equal(reviewsSeen(agent), 2);

    await host.submitReview(id, head, "approve" satisfies Verdict, {
      title: "Approved",
      fields: [],
      sections: [],
    });
    const done = await runOnCi(r, agent, host);
    assert.equal(done.code, 0, done.stderr);
    assert.match(
      done.stdout,
      new RegExp(
        `^Run: item 1 is done: the binding review approved ${head} on the pull request$`,
        "m",
      ),
    );
  });

  it("goes to the fix only when the request for changes stands on the pull request", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: REQUEST }],
      fix: [{}],
    });
    const first = await runOnCi(r, agent, host);
    assert.equal(first.code, 0, first.stderr);
    assert.match(
      first.stdout,
      /^Run: item 1 waits: review round 1 says request-changes in review\.md/m,
    );
    const id = host.pulls[0]?.id ?? "";
    host.push(id, originTip(r));

    const unpublished = await runOnCi(r, agent, host);
    assert.equal(unpublished.code, 0, unpublished.stderr);
    assert.match(
      unpublished.stdout,
      /^Run: item 1 waits: review\.md of round 1 says request-changes, and the pull request holds no native review of its head [0-9a-f]{40} that says so; winch publish-review publishes it$/m,
    );
    assert.equal(agent.seen().filter((s) => s.step === "fix").length, 0);

    await host.submitReview(id, originTip(r), "request-changes", {
      title: "Changes",
      fields: [],
      sections: [],
    });
    await runOnCi(r, agent, host);
    assert.ok(
      agent.seen().some((s) => s.step === "fix"),
      "the fix did not start",
    );
  });

  it("reviews the head in a new round when its code moved after a request for changes, and stops at the round limit", async () => {
    for (const rounds of [3, 1]) {
      const r = runRepos(rounds);
      const { host } = followingHost(r);
      const agent = runAgent(scratch, {
        plan: [{ phases: 1 }],
        "plan-review": [{ verdict: "approve" }],
        phase: [{}],
        review: [
          { review: REQUEST },
          {
            review: review("request-changes", [
              finding(1, "critical", "The sum is off by one"),
              finding(2, "note", "A name could be clearer"),
              finding(3, "note", "src/later.ts is never imported"),
            ]),
          },
        ],
      });
      const first = await runOnCi(r, agent, host);
      assert.equal(first.code, 0, first.stderr);
      assert.match(first.stdout, /waits: review round 1 says request-changes/);
      // The request for changes is published on winch's commit of review.md, and then a person
      // pushes a change of the code: no review judged that head, and publish-review refuses it.
      assert.equal((await publish(r, host, REVIEW_FILE)).code, 0);
      commitOn(r, { "src/later.ts": "export const later = 1;\n" });
      const refused = await publish(r, host, REVIEW_FILE);
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /the next review judges the head/);

      const next = await runOnCi(r, agent, host);
      if (rounds === 3) {
        assert.equal(next.code, 0, next.stderr);
        assert.equal(reviewsSeen(agent), 2);
        assert.match(
          next.stdout,
          /^Run: item 1 waits: review round 2 says request-changes in review\.md/m,
        );
      } else {
        // The round the moved head needs is one the limit does not allow: a stop, as at any limit.
        assert.equal(reviewsSeen(agent), 1);
        assert.match(
          `${next.stdout}${next.stderr}`,
          /the code review loop has used 1 of limits\.rounds, 1/,
        );
        const after = await runOnCi(r, agent, host);
        assert.equal(reviewsSeen(agent), 1, after.stdout);
        assert.doesNotMatch(after.stdout, /waits/);
      }
    }
  });

  it("reviews again rather than approve a head with a commit after the one an approve judged, also one inside the item folder", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: APPROVE }, { review: APPROVE }],
    });
    assert.equal((await runOnCi(r, agent, host)).code, 0);
    commitOn(r, { [`${ITEM_DIR}/notes.md`]: "A note no review read\n" });
    const refused = await publish(r, host, REVIEW_FILE);
    assert.equal(refused.code, 1);
    assert.deepEqual(reviewsOf(host), []);
    freshCheckout(r);
    const next = await runOnCi(r, agent, host);
    assert.equal(next.code, 0, next.stderr);
    assert.equal(reviewsSeen(agent), 2);
    assert.doesNotMatch(next.stdout, /is done/);
  });

  it("fails, and never waits, when the pull request moved off the default branch or comes from a fork", async () => {
    for (const change of ["base", "fork"] as const) {
      const r = runRepos();
      const { host } = followingHost(r);
      const agent = runAgent(scratch, {
        plan: [{ phases: 1 }],
        "plan-review": [{ verdict: "approve" }],
        phase: [{}],
        review: [{ review: REQUEST }],
      });
      const first = await runOnCi(r, agent, host);
      assert.equal(first.code, 0, first.stderr);
      const pull = host.pulls[0];
      assert.ok(pull !== undefined);
      // winch publish-review refuses such a pull request for good, so no run may wait for it.
      if (change === "base") pull.base = "release";
      else pull.fromFork = true;

      const result = await runOnCi(r, agent, host);
      assert.equal(result.code, 1, result.stdout);
      assert.doesNotMatch(result.stdout, /waits/);
      assert.match(
        result.stderr,
        change === "base"
          ? /^winch run: the run of item 1 cannot read the binding verdict from its pull request: \S+ targets "release", not the default branch main; a review counts only on a pull request into the default branch$/m
          : /^winch run: the run of item 1 cannot read the binding verdict from its pull request: \S+ comes from a fork, and winch reviews only its own item branches$/m,
      );
      assert.equal(reviewsSeen(agent), 1);
    }
  });

  it("takes no verdict of a pull request whose head is not the commit the run goes on from, and waits naming both", async () => {
    const r = runRepos();
    const { host, control } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: APPROVE }],
    });
    assert.equal((await runOnCi(r, agent, host)).code, 0);
    const id = host.pulls[0]?.id ?? "";
    const approved = originTip(r);
    await host.submitReview(id, approved, "approve", {
      title: "Approved",
      fields: [],
      sections: [],
    });
    // The item branch holds a commit the pull request does not show yet.
    control.frozen = true;
    const ahead = commitOn(r, { "src/later.ts": "export const later = 1;\n" });
    freshCheckout(r);
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /is done/);
    assert.match(
      result.stdout,
      new RegExp(
        `^Run: item 1 waits: the pull request's head is ${approved}, and the item branch the run goes on from is at ${ahead}`,
        "m",
      ),
    );
    assert.equal(reviewsSeen(agent), 1);
  });

  // The pull request's head read again when it lags behind the branch (#199).
  const EARLIER = "a".repeat(40);
  const PAUSES = [2000, 4000, 8000, 15000, 30000];

  /**
   * Counts the host's reads of the state and of the verdict, and answers `EARLIER` as the head for
   * the first `lag` reads of the state, as GitHub does for a while after a push.
   */
  function lagging(host: MemoryHost, lag: number) {
    const control = { lag, states: 0, verdicts: 0 };
    const state = host.pullRequestState.bind(host);
    host.pullRequestState = async (id) => {
      const read = await state(id);
      control.states += 1;
      return control.states <= control.lag ? { ...read, head: EARLIER } : read;
    };
    const verdict = host.verdictFor.bind(host);
    host.verdictFor = async (...args) => {
      control.verdicts += 1;
      return verdict(...args);
    };
    return control;
  }

  const ITEM = "1";
  const told = () => tracker.comments(ITEM).length;
  const signalled = async () =>
    (await tracker.read(ITEM)).signals.includes("needs-human");

  it("reads the head again after two pauses when the host shows an earlier commit twice, and goes on to the review (#199)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const control = lagging(host, 2);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: APPROVE }],
    });
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.pauses, [2000, 4000]);
    assert.equal(reviewsSeen(agent), 1);
    assert.doesNotMatch(result.stdout, /the pull request's head is/);
    assert.ok(control.states >= 3);
  });

  it("reads the head 5 more times, ends with the wait line, and tells a person once, when the head never catches up (#199)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: APPROVE }],
    });
    assert.equal((await runOnCi(r, agent, host)).code, 0);
    await tracker.clearSignal(ITEM, "needs-human");
    freshCheckout(r);
    const tip = originTip(r);
    const control = lagging(host, Number.POSITIVE_INFINITY);
    const before = told();
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(control.states, 6);
    assert.deepEqual(result.pauses, PAUSES);
    assert.equal(control.verdicts, 1);
    assert.match(
      result.stdout,
      new RegExp(
        `^Run: item 1 waits: the pull request's head is ${EARLIER}, and the item branch the run goes on from is at ${tip}; `,
        "m",
      ),
    );
    assert.equal(told(), before + 1);
    const text = JSON.stringify(tracker.comments(ITEM).at(-1)?.body);
    assert.match(text, /Run stopped/);
    assert.match(text, /Stopped at: review|Stopped at.*review/);
    assert.match(text, /Reason.*head-differs/);
    assert.ok(text.includes(EARLIER), text);
    assert.ok(text.includes(tip), text);
    assert.match(text, /winch run 1|start the run again/i);
    assert.equal(await signalled(), true);
    assert.equal(originTip(r), tip);
    assert.equal(reviewsSeen(agent), 1);
  });

  it("fails as today, and tells nobody, when the second read of the head fails (#199)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: APPROVE }],
    });
    assert.equal((await runOnCi(r, agent, host)).code, 0);
    await tracker.clearSignal(ITEM, "needs-human");
    freshCheckout(r);
    const control = lagging(host, Number.POSITIVE_INFINITY);
    const state = host.pullRequestState.bind(host);
    host.pullRequestState = async (id) => {
      if (control.states === 1) {
        control.states += 1;
        throw new Error("the host failed on the second read");
      }
      return state(id);
    };
    const before = told();
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 1, result.stdout);
    assert.match(
      result.stderr,
      /^winch run: the run of item 1 cannot read the binding verdict from its pull request: the host failed on the second read$/m,
    );
    assert.deepEqual(result.pauses, [2000]);
    assert.equal(told(), before);
    assert.equal(await signalled(), false);
  });

  it("tells nobody when the wait is for a verdict that is not published (#199)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    // A committed request for changes: an approve is not committed, so it would be reviewed again.
    const agent = await requested(r, host);
    await tracker.clearSignal(ITEM, "needs-human");
    freshCheckout(r);
    const before = told();
    const again = await runOnCi(r, agent, host);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, UNPUBLISHED);
    assert.equal(reviewsSeen(agent), 1);
    assert.deepEqual(again.pauses, []);
    assert.equal(told(), before);
    assert.equal(await signalled(), false);
  });

  it("reads the state once, the verdict once, and pauses never when the head is the tip at once (#199)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: APPROVE }],
    });
    assert.equal((await runOnCi(r, agent, host)).code, 0);
    freshCheckout(r);
    const control = lagging(host, 0);
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.pauses, []);
    assert.equal(control.states, 1);
    assert.equal(control.verdicts, 1);
  });

  it("answers a pull request that is merged, closed, from a fork or into another branch at the first read, with no pause (#199)", async () => {
    for (const change of ["merged", "closed", "fork", "base"] as const) {
      const r = runRepos();
      const { host } = followingHost(r);
      const agent = runAgent(scratch, {
        plan: [{ phases: 1 }],
        "plan-review": [{ verdict: "approve" }],
        phase: [{}],
        review: [{ review: APPROVE }],
      });
      assert.equal((await runOnCi(r, agent, host)).code, 0);
      freshCheckout(r);
      const pull = host.pulls[0];
      assert.ok(pull !== undefined);
      if (change === "merged") host.merge(pull.id, originTip(r));
      else if (change === "closed") host.close(pull.id);
      else if (change === "fork") pull.fromFork = true;
      else pull.base = "release";
      // The head the host shows lags in every case, so only the first read's answer ends it.
      const control = lagging(host, Number.POSITIVE_INFINITY);
      const result = await runOnCi(r, agent, host);
      assert.equal(control.states, 1, change);
      assert.deepEqual(result.pauses, [], change);
      assert.equal(control.verdicts, 0, change);
      assert.equal(result.code, 1, `${change}: ${result.stdout}`);
    }
  });

  // #76: the template publishes again on exit 5, in the job that ran winch run.
  const UNPUBLISHED =
    /^Run: item 1 waits: review\.md of round 1 says request-changes, and the pull request holds no native review of its head [0-9a-f]{40} that says so; winch publish-review publishes it$/m;

  function fixesSeen(agent: ReturnType<typeof runAgent>): number {
    return agent.seen().filter((s) => s.step === "fix").length;
  }

  function ordersOnOrigin(r: Repos): number {
    const text = git(
      r.origin,
      "cat-file",
      "blob",
      `${BRANCH}:${ITEM_DIR}/fix-orders.md`,
    );
    return text.split("\n").filter((line) => line.startsWith("## Order "))
      .length;
  }

  it("exits 5 when the order of a /winch fix moved the head past the published request for changes, and goes to the fix once it is published again (#76)", async () => {
    const r = runRepos(1);
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [
        { review: REQUEST },
        {
          review: review("approve", [
            finding(1, "critical", "The sum is off by one").replace(
              "status: open",
              "status: fixed",
            ),
            finding(2, "note", "A name could be clearer"),
          ]),
        },
      ],
      fix: [{ decisions: { 1: "fixed" }, files: { "sum.txt": "right\n" } }],
    });
    await runOnCi(r, agent, host);
    assert.equal((await publish(r, host, REVIEW_FILE)).code, 0);
    const stopped = await runOnCi(r, agent, host);
    assert.equal(stopped.code, 1, stopped.stderr);
    assert.equal(
      parseRecord(
        git(
          r.origin,
          "cat-file",
          "blob",
          `${BRANCH}:${ITEM_DIR}/${RECORD_FILE}`,
        ),
      ).stopped?.reason,
      "rounds",
    );
    const stopTip = originTip(r);
    const id = host.addComment(
      host.pulls[0]?.id ?? "",
      ACTOR,
      "2099-01-01T00:00:00Z",
      "/winch fix F1 make the sum right",
    );

    const ordered = await runOnCi(r, agent, host, ["--fix-comment", id]);
    assert.equal(ordered.code, 5, ordered.stderr);
    assert.match(ordered.stdout, /^Fix order: comment \S+ orders round 2 /m);
    assert.match(ordered.stdout, UNPUBLISHED);
    const orderTip = originTip(r);
    assert.notEqual(orderTip, stopTip);
    assert.equal(fixesSeen(agent), 0);

    // The job started again with the same comment before the publishing: no second order.
    const again = await runOnCi(r, agent, host, ["--fix-comment", id]);
    assert.equal(again.code, 5, again.stderr);
    assert.match(again.stdout, /^Fix order: comment \S+ is taken already/m);
    assert.match(again.stdout, UNPUBLISHED);
    assert.equal(originTip(r), orderTip);
    assert.equal(ordersOnOrigin(r), 1);
    assert.equal(fixesSeen(agent), 0);

    assert.equal((await publish(r, host, REVIEW_FILE)).code, 0);
    const fixed = await runOnCi(r, agent, host);
    assert.equal(fixed.code, 0, fixed.stderr);
    assert.doesNotMatch(fixed.stdout, UNPUBLISHED);
    assert.match(fixed.stdout, /^Run: fix \(round 1\) for item 1$/m);
    assert.equal(fixesSeen(agent), 1);
    assert.match(
      fixed.stdout,
      /^Run: item 1 waits: review round 2 says approve in review\.md/m,
    );
  });

  it("exits 5 when the stop of a fix that failed moved the head past the published request for changes (#76)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: REQUEST }],
      fix: [{ exit: 3 }],
    });
    await runOnCi(r, agent, host);
    const published = originTip(r);
    assert.equal((await publish(r, host, REVIEW_FILE)).code, 0);
    const failed = await runOnCi(r, agent, host);
    assert.equal(failed.code, 1, failed.stderr);
    assert.equal(fixesSeen(agent), 1);
    assert.notEqual(originTip(r), published);

    const next = await runOnCi(r, agent, host);
    assert.equal(next.code, 5, next.stderr);
    assert.match(next.stdout, UNPUBLISHED);
    assert.equal(fixesSeen(agent), 1);
  });

  /** A stop in the record committed on origin's item branch, as an earlier start left it. */
  function stopOn(r: Repos, reason: string): string {
    const path = `${ITEM_DIR}/${RECORD_FILE}`;
    const record = parseRecord(
      git(r.origin, "cat-file", "blob", `${BRANCH}:${path}`),
    );
    record.stopped = { reason, step: "fix", round: 1 };
    return commitOn(r, { [path]: serializeRecord(record) });
  }

  /** A run up to the committed request for changes of round 1, which waits for its publishing. */
  async function requested(r: Repos, host: MemoryHost) {
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: REQUEST }],
      fix: [{}],
    });
    const first = await runOnCi(r, agent, host);
    assert.match(first.stdout, /waits: review round 1 says request-changes/);
    return agent;
  }

  it("proves the publishing by the reviewer's native verdict on an earlier commit, not by a stop in the record (#76)", async () => {
    // Never published, with a token-end stop an earlier start committed: no proof, exit 0.
    const unpublished = runRepos();
    const quiet = followingHost(unpublished).host;
    const a = await requested(unpublished, quiet);
    stopOn(unpublished, "token-end");
    const waits = await runOnCi(unpublished, a, quiet);
    assert.equal(waits.code, 0, waits.stderr);
    assert.match(waits.stdout, UNPUBLISHED);

    // Another identity's request for changes on that commit proves nothing either.
    const other = runRepos();
    const host = followingHost(other).host;
    const b = await requested(other, host);
    const earlier = originTip(other);
    const pull = host.pulls[0];
    assert.ok(pull !== undefined);
    pull.reviews.push({
      verdict: "request-changes",
      commit: earlier,
      author: "someone-else[bot]",
      at: "2099-01-01T00:00:00Z",
      body: "Changes",
      dismissed: false,
    });
    stopOn(other, "rounds");
    const notTheReviewer = await runOnCi(other, b, host);
    assert.equal(notTheReviewer.code, 0, notTheReviewer.stderr);
    assert.match(notTheReviewer.stdout, UNPUBLISHED);

    // The reviewer's verdict of another kind than review.md's proves nothing.
    pull.reviews.push({
      verdict: "approve",
      commit: earlier,
      author: REVIEWER,
      at: "2099-01-01T00:00:00Z",
      body: "Approved",
      dismissed: false,
    });
    const otherKind = await runOnCi(other, b, host);
    assert.equal(otherKind.code, 0, otherKind.stderr);
    assert.match(otherKind.stdout, UNPUBLISHED);

    // The reviewer's own request for changes on that commit, its latest there, is the proof: exit 5.
    pull.reviews.push({
      verdict: "request-changes",
      commit: earlier,
      author: REVIEWER,
      at: "2099-01-01T00:00:00Z",
      body: "Changes",
      dismissed: false,
    });
    const proven = await runOnCi(other, b, host);
    assert.equal(proven.code, 5, proven.stderr);
    assert.match(proven.stdout, UNPUBLISHED);
    assert.equal(fixesSeen(b), 0);
  });

  it("exits 1, naming the commit, when the native review of an earlier commit cannot be read (#76)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = await requested(r, host);
    assert.equal((await publish(r, host, REVIEW_FILE)).code, 0);
    const earlier = originTip(r);
    stopOn(r, "rounds");
    const read = host.verdictFor.bind(host);
    host.verdictFor = async (id, commit, identity) => {
      if (commit === earlier) throw new Error("reviews failed on purpose");
      return read(id, commit, identity);
    };
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      `winch run: the run of item 1 cannot read the binding verdict from its pull request: the native review of ${REVIEWER} on the earlier commit ${earlier} could not be read, so winch cannot tell whether the verdict of review.md is to be published again: reviews failed on purpose\n`,
    );
    assert.doesNotMatch(result.stdout, /waits/);
  });

  it("waits with exit 0, reading no earlier verdict, while the pull request's head lags behind the item branch (#76)", async () => {
    const r = runRepos();
    const { host, control } = followingHost(r);
    const agent = await requested(r, host);
    assert.equal((await publish(r, host, REVIEW_FILE)).code, 0);
    const published = originTip(r);
    control.frozen = true;
    const tip = stopOn(r, "rounds");
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(
        `^Run: item 1 waits: the pull request's head is ${published}, and the item branch the run goes on from is at ${tip};`,
        "m",
      ),
    );
    assert.equal(fixesSeen(agent), 0);
  });

  it("leaves the item as it is when the token is gone while an earlier verdict cannot be read and no round is left (#76)", async () => {
    const r = runRepos(1);
    const { host } = followingHost(r);
    const agent = await requested(r, host);
    const tip = originTip(r);
    const recordPath = `${ITEM_DIR}/${RECORD_FILE}`;
    const recordBefore = git(
      r.origin,
      "cat-file",
      "blob",
      `${BRANCH}:${recordPath}`,
    );
    assert.equal(parseRecord(recordBefore).stopped, null);
    let clock = Date.parse("2098-12-31T00:00:00Z");
    let failed: string | null = null;
    const read = host.verdictFor.bind(host);
    host.verdictFor = async (pull, commit, identity) => {
      if (commit !== host.pulls[0]?.head) {
        failed = commit;
        clock = Date.parse("2099-01-02T00:00:00Z");
        throw new Error("reviews failed on purpose");
      }
      return read(pull, commit, identity);
    };
    const own = trackerWith();
    const { out, io } = capture();
    const code = await run(["run", "1"], io, {
      cwd: r.work,
      env: {
        ...envWith(agent.bin, CI_ENV),
        WINCH_TOKEN_EXPIRES_AT: "2099-01-01T00:00:00Z",
      },
      now: () => new Date(clock),
      tracker: () => own,
      host: () => host,
      steps: STEPS,
      actions: ACTIONS,
    });
    assert.ok(failed !== null, out.stdout + out.stderr);
    assert.notEqual(code, 0, out.stdout + out.stderr);
    assert.equal(originTip(r), tip, out.stderr);
    assert.equal(
      git(r.origin, "cat-file", "blob", `${BRANCH}:${recordPath}`),
      recordBefore,
    );
    assert.ok(!(await own.read("1")).signals.includes("needs-human"));
    assert.match(
      out.stderr,
      new RegExp(`on the earlier commit ${failed} could not be read`),
    );
    assert.match(out.stderr, /^winch run: item 1 is left as it is at /m);
  });

  /** The host stand-in fails every read of a verdict but the one of the pull request's head. */
  function headOnly(host: MemoryHost): void {
    const read = host.verdictFor.bind(host);
    host.verdictFor = async (id, commit, identity) => {
      if (commit !== host.pulls[0]?.head) {
        throw new Error("reviews failed on purpose");
      }
      return read(id, commit, identity);
    };
  }

  it("reads no earlier verdict, and goes on to round 2, after a fix that answered with Decision: lines only (#76)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [
        { review: REQUEST },
        {
          review: review("approve", [
            finding(1, "critical", "The sum is off by one").replace(
              "status: open",
              "status: fixed",
            ),
            finding(2, "note", "A name could be clearer"),
          ]),
        },
      ],
      fix: [{ decisions: { 1: "fixed" } }],
    });
    await runOnCi(r, agent, host);
    assert.equal((await publish(r, host, REVIEW_FILE)).code, 0);
    headOnly(host);
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fixesSeen(agent), 1);
    assert.equal(reviewsSeen(agent), 2);
    assert.match(
      result.stdout,
      /^Run: item 1 waits: review round 2 says approve in review\.md/m,
    );
  });

  it("reads no earlier verdict, and ends approved, when the reviewer approved the head natively over a committed request for changes (#76)", async () => {
    const r = runRepos();
    const { host } = followingHost(r);
    await requested(r, host);
    const head = originTip(r);
    host.push(host.pulls[0]?.id ?? "", head);
    await host.submitReview(host.pulls[0]?.id ?? "", head, "approve", {
      title: "Approved",
      fields: [],
      sections: [],
    });
    headOnly(host);
    const agent = runAgent(scratch, {});
    const result = await runOnCi(r, agent, host);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(
        `^Run: item 1 is done: the binding review approved ${head} on the pull request$`,
        "m",
      ),
    );
    assert.deepEqual(agent.seen(), []);
  });
});

describe("the row of review with a binding verdict (#67)", () => {
  const HEAD = "a".repeat(40);
  /** The pull request's view for the run, at the commit the run goes on from, the code unmoved. */
  const on = (
    verdict: Verdict | null,
    more: { tip?: string; moved?: string | null } = {},
  ) => ({ head: HEAD, tip: HEAD, verdict, moved: null, ...more });
  /** An item at the code review, its round 1 committed with `review`, and the verdict on the pull request. */
  function atReview(
    review: { verdict: "approve" | "request-changes"; answered?: boolean },
    binding: ItemView["binding"],
    rounds = 3,
  ): ItemView {
    const plan = Buffer.from("# Plan\n");
    const sha = createHash("sha256").update(plan).digest("hex");
    return {
      record: {
        ...emptyRecord("1"),
        pullRequest: {
          id: "1",
          url: "https://host.example/acme/widgets/pull/1",
          metricsComment: null,
          openedEvent: null,
          reviewComments: [],
        },
        rounds: {
          planReview: [{ round: 1, fixAttempts: 0 }],
          codeReview: [{ round: 1, fixAttempts: 0 }],
        },
        admission: { planSha256: sha, way: "review", round: 1 },
        phases: [
          {
            phase: 1,
            commit: "b".repeat(40),
            fixAttempts: 0,
            humanCheck: null,
          },
        ],
      },
      limits: {
        budgetUsd: null,
        rounds,
        fixAttempts: 2,
        checkSeconds: 600,
      },
      binding,
      committed: (name) =>
        name === "plan.md"
          ? plan
          : name === "requirements.md"
            ? Buffer.from("# R\n")
            : null,
      facts: (step) =>
        step === "plan"
          ? { complete: true, questions: [], phases: 1 }
          : step === "plan-review"
            ? { verdict: "approve", round: 1, planSha256: sha }
            : step === "review"
              ? { ...review, round: 1 }
              : null,
    };
  }

  it("does not end the run on a committed review.md that says approve without the native approve", () => {
    const committed = { verdict: "approve" } as const;
    // Advisory, as #45 built it: the file ends the run.
    assert.ok("end" in locate(atReview(committed, null)));
    for (const verdict of [null, "request-changes"] as const) {
      const where = locate(atReview(committed, on(verdict)));
      assert.ok("wait" in where, JSON.stringify(where));
    }
    assert.deepEqual(locate(atReview(committed, on("approve"))), {
      end: `the binding review approved ${HEAD} on the pull request`,
    });
  });

  it("goes to the fix on a committed request-changes only when the pull request's verdict says so", () => {
    const committed = { verdict: "request-changes" } as const;
    const fix = locate(atReview(committed, on("request-changes")));
    assert.ok("at" in fix && fix.at.station === "fix", JSON.stringify(fix));
    assert.ok("wait" in locate(atReview(committed, on(null))));
  });
  it("waits, naming both commits, when the pull request's head is not the commit the run goes on from", () => {
    const tip = "b".repeat(40);
    for (const verdict of ["approve", "request-changes", null] as const) {
      for (const committed of ["approve", "request-changes"] as const) {
        const where = locate(
          atReview({ verdict: committed }, on(verdict, { tip })),
        );
        assert.deepEqual(where, {
          wait: `the pull request's head is ${HEAD}, and the item branch the run goes on from is at ${tip}; a verdict counts only for the commit the run goes on from, so the run goes on once the pull request shows it`,
        });
      }
    }
  });

  it("starts a new round on a head whose code is not the code the committed review judged, within limits.rounds", () => {
    const moved = 'the commits since change "src/app.ts"';
    for (const committed of ["approve", "request-changes"] as const) {
      const where = locate(
        atReview({ verdict: committed }, on(null, { moved })),
      );
      assert.ok(
        "at" in where &&
          where.at.station === "review" &&
          where.at.round === 2 &&
          where.at.opens === "codeReview",
        JSON.stringify(where),
      );
      // Without a round left, the run stops as at any limit, and never waits for a verdict
      // that publish-review would refuse.
      const stopped = locate(
        atReview({ verdict: committed }, on(null, { moved }), 1),
      );
      assert.ok(
        "stop" in stopped && stopped.stop.reason === "rounds",
        JSON.stringify(stopped),
      );
    }
    // A request for changes that stands on the head goes to the fix, moved or not: winch's own
    // commit after it is not a move.
    const fix = locate(
      atReview({ verdict: "request-changes" }, on("request-changes")),
    );
    assert.ok("at" in fix && fix.at.station === "fix", JSON.stringify(fix));
  });
});
