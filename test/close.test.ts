import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ABSENT_WINDOW_MS,
  AGAIN_EXIT,
  type ClosedMark,
  markRef,
  pushMark,
  readMark,
} from "../src/close.ts";
import type { CodeHost } from "../src/host/contract.ts";
import { emptyRecord, serializeRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import type { Tracker } from "../src/tracker/contract.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { MemoryHost, standInHead } from "./helpers/memory-host.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import {
  BRANCH,
  type FaultyTracker,
  ITEM_DIR,
  seedBranch,
  TAKE_NOW,
  takenRequirements,
  trackerWith,
  winch,
} from "./helpers/step-run.ts";

// `winch close` (#70): what is left to do after the merge, once, however often it is called and
// wherever an earlier call died.

const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
});

const MERGE = "a".repeat(40);
const PULL = "https://host.example/acme/widgets/pull/1";
const HEAD = standInHead(BRANCH);
const REF = "refs/winch/closed/1";
const LINK = "https://ci.example/runs/7";
/** What winch wrote for an earlier attempt, in the form it gives each text, by its own account. */
const EARLIER = "00000000-0000-4000-8000-00000000000e";
const EARLIER_NOTICE = `### Default branch red\\: Add a greeting\n\n- **Attempt:** ${EARLIER}\n`;
const EARLIER_TRACE = `### Item 1 is closed after the merge\n\n- **Attempt:** ${EARLIER}\n`;
const DAY = 24 * 60 * 60_000;

interface World {
  r: Repos;
  tracker: FaultyTracker;
  host: MemoryHost;
  now: Date;
}

/** The record of item 1 as a run leaves it once the pull request is open. */
function recordWithPull(id = "1", item = "1"): string {
  return serializeRecord({
    ...emptyRecord(item),
    pullRequest: {
      id,
      url: PULL,
      metricsComment: null,
      openedEvent: null,
      reviewComments: [],
    },
  });
}

/** Item 1 with `needs-human`, its branch on origin and its pull request, still open. */
async function world(record: string | null = recordWithPull()): Promise<World> {
  const r = makeRepos({ [SETUP_PATH]: MAIN_SETUP });
  repos.push(r);
  seedBranch(r, {
    [`${ITEM_DIR}/requirements.md`]: takenRequirements(),
    ...(record === null
      ? {}
      : { [`${ITEM_DIR}/execution-record.json`]: record }),
  });
  const tracker = trackerWith();
  await tracker.setSignal("1", "needs-human");
  // One account writes on the tracker and on the host, as one token does on GitHub.
  const host = new MemoryHost("winch");
  host.clock = () => TAKE_NOW.toISOString();
  host.addPull({ branch: BRANCH });
  return { r, tracker, host, now: TAKE_NOW };
}

/** The squash merge on origin, which deletes the item branch there as GitHub can. */
function squash(r: Repos): void {
  const dir = mkdtempSync(join(r.root, "merge-"));
  git(r.root, "clone", "--quiet", r.origin, dir);
  git(dir, "merge", "--quiet", "--squash", `origin/${BRANCH}`);
  git(dir, "commit", "--quiet", "-m", "The item, squashed");
  git(dir, "push", "--quiet", "origin", "HEAD:main", `:${BRANCH}`);
}

async function merged(): Promise<World> {
  const w = await world();
  squash(w.r);
  w.host.merge("1", MERGE);
  // Comments of winch's own account that do not hold the attempt, as a real item has them.
  const at = TAKE_NOW.toISOString();
  w.tracker.addComment("1", EARLIER_NOTICE, "winch", at);
  w.host.addComment("1", "winch", at, EARLIER_TRACE);
  return w;
}

function report(
  w: World,
  name: string,
  conclusion: "success" | "failure" | "pending",
  commit = MERGE,
  link: string | null = LINK,
): void {
  w.host.reportCheck({ name, conclusion, link, commit, required: true });
}

function close(
  w: World,
  tracker: Tracker = w.tracker,
  host: CodeHost = w.host,
) {
  return winch(["close", "1"], {
    cwd: w.r.work,
    env: gitEnv,
    tracker: () => tracker,
    host: () => host,
    now: () => w.now,
  });
}

/** All a call could have written, the item opened again in between not counted. */
function written(w: World) {
  return {
    refs: git(w.r.origin, "for-each-ref", "--format=%(refname) %(objectname)"),
    items: w.tracker.refs().map((ref) => ({
      ref,
      comments: w.tracker.comments(ref),
      links: w.tracker.links(ref),
    })),
    pulls: structuredClone(w.host.pulls),
  };
}

async function everything(w: World) {
  return { ...written(w), item: await w.tracker.read("1") };
}

function marks(w: World): string {
  return git(w.r.origin, "for-each-ref", "--format=%(refname)", "refs/winch");
}

function mark(w: World): ClosedMark {
  const found = readMark(w.r.work, "1", gitEnv);
  assert.ok(found?.mark, "origin holds no mark");
  return found.mark;
}

/** The comments on the pull request but the one that was there before the first call. */
function traces(w: World): string[] {
  return (w.host.pulls[0]?.comments ?? [])
    .map((comment) => comment.body)
    .filter((body) => body !== EARLIER_TRACE);
}

function bugs(w: World): string[] {
  return w.tracker.refs().filter((ref) => w.tracker.isBug(ref));
}

function notices(w: World): string[] {
  return w.tracker
    .comments("1")
    .map((comment) => String(comment.body))
    .filter(
      (body) =>
        body.startsWith("### Default branch red") && body !== EARLIER_NOTICE,
    );
}

/** Whether the item, opened again by a person, still carries the signal. */
async function carriesNeedsHuman(w: World): Promise<boolean> {
  w.tracker.reopen("1");
  return (await w.tracker.read("1")).signals.includes("needs-human");
}

/** `target` in which something happens right before `operation`. */
function interrupted<T extends object>(
  target: T,
  operation: string,
  happens: () => void,
): T {
  return new Proxy(target, {
    get(object, name) {
      const value = Reflect.get(object, name, object);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (name === operation) happens();
        return value.apply(object, args);
      };
    },
  });
}

/** `target` whose `operation` throws, before or after it did what it does. */
function dying<T extends object>(
  target: T,
  operation: string,
  when: "before" | "after",
): T {
  return new Proxy(target, {
    get(object, name) {
      const value = Reflect.get(object, name, object);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (name === operation && when === "before") {
          throw new Error(`died before ${operation}`);
        }
        const result = await value.apply(object, args);
        if (name === operation) throw new Error(`died after ${operation}`);
        return result;
      };
    },
  });
}

describe("winch close on a merged pull request (#70)", () => {
  it("closes the item, clears needs-human, links, marks and leaves one comment, and a second call changes nothing", async () => {
    const w = await merged();
    const head = git(w.r.work, "symbolic-ref", "HEAD");
    const first = await close(w);
    assert.deepEqual([first.code, first.stderr], [0, ""]);
    assert.equal((await w.tracker.read("1")).closed, true);
    assert.deepEqual(w.tracker.links("1"), [{ url: PULL }]);
    const { attempt, ...rest } = mark(w);
    assert.deepEqual(rest, {
      item: "1",
      pullRequest: { id: "1", url: PULL },
      mergeCommit: MERGE,
      at: TAKE_NOW.toISOString(),
      startedBy: "alice",
    });
    const [trace, ...more] = traces(w);
    assert.deepEqual(more, []);
    assert.match(trace ?? "", new RegExp(`\\*\\*Attempt:\\*\\* ${attempt}`));
    assert.match(trace ?? "", new RegExp(`\\*\\*Merge commit:\\*\\* ${MERGE}`));

    const before = await everything(w);
    // It would die if it linked the pull request again.
    const second = await close(
      w,
      dying<Tracker>(w.tracker, "linkPullRequest", "before"),
    );
    assert.deepEqual([second.code, second.stderr], [0, ""]);
    assert.deepEqual(await everything(w), before);
    assert.deepEqual(bugs(w), []);
    assert.equal(await carriesNeedsHuman(w), false);
    assert.equal(git(w.r.work, "symbolic-ref", "HEAD"), head);
    assert.equal(git(w.r.work, "status", "--porcelain"), "");
  });

  it("finds the pull request in the record of the item branch when origin still has it", async () => {
    const w = await world();
    w.host.merge("1", MERGE);
    assert.equal((await close(w)).code, 0);
    assert.equal((await w.tracker.read("1")).closed, true);
    // It deletes no branch.
    assert.match(written(w).refs, new RegExp(`refs/heads/${BRANCH} `));
  });

  it("looks for the record on origin only, whatever branches of the item the clone has", async () => {
    const onlyHere = (w: World, branch: string, folder: string) => {
      git(w.r.work, "switch", "--quiet", "-c", branch);
      writeFile(join(w.r.work, folder, "requirements.md"), "only here\n");
      git(w.r.work, "add", "--all");
      git(w.r.work, "commit", "--quiet", "-m", "Only in this clone");
    };
    // Origin holds the item branch, and the clone's own has diverged from it.
    const diverged = await world();
    onlyHere(diverged, BRANCH, ITEM_DIR);
    diverged.host.merge("1", MERGE);
    // Origin's branch is gone, and the clone keeps one from before the item got another title.
    const older = await merged();
    onlyHere(older, "winch/1-an-older-title", ".winch/items/1-an-older-title");
    for (const w of [diverged, older]) {
      const result = await close(w);
      assert.deepEqual([result.code, result.stderr], [0, ""]);
      assert.equal((await w.tracker.read("1")).closed, true);
    }
  });

  it("refuses when origin has more than one branch for the item", async () => {
    const w = await world();
    w.host.merge("1", MERGE);
    seedBranch(w.r, { "a.txt": "a\n" }, "winch/1-another-title");
    const result = await close(w);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /more than one branch for item 1: /);
    assert.equal(marks(w), "");
  });

  it("leaves the item as it is when a person opened it again after a call that finished", async () => {
    const w = await merged();
    assert.equal((await close(w)).code, 0);
    w.tracker.reopen("1");
    await w.tracker.setSignal("1", "needs-human");
    const before = await everything(w);
    assert.equal((await close(w)).code, 0);
    assert.deepEqual(await everything(w), before);

    // The checks are still looked after, and the item is left open.
    report(w, "check", "failure");
    assert.equal((await close(w)).code, 0);
    assert.equal(bugs(w).length, 1);
    const item = await w.tracker.read("1");
    assert.equal(item.closed, false);
    assert.ok(item.signals.includes("needs-human"));
  });
});

describe("a red default branch after the merge (#70)", () => {
  it("opens one bug with the pull request and the check linked, and notifies once, over two calls", async () => {
    const w = await merged();
    report(w, "check", "failure");
    const first = await close(w);
    assert.equal(first.code, 0);
    assert.match(
      first.stderr,
      /main is red after the merge of .*: check did not pass on a{40}; item 2 reports it/,
    );
    const before = await everything(w);
    assert.equal((await close(w)).code, 0);
    assert.deepEqual(await everything(w), before);

    assert.deepEqual(bugs(w), ["2"]);
    const bug = await w.tracker.read("2");
    assert.deepEqual(bug.signals, []);
    assert.ok(bug.description.includes(`- Pull request: <${PULL}>`));
    assert.ok(bug.description.includes(`- Check 1: <${LINK}>`));
    assert.ok(bug.description.includes(MERGE));
    const [notice, ...more] = notices(w);
    assert.deepEqual(more, []);
    assert.match(notice ?? "", /\*\*Bug:\*\* item 2$/m);
    assert.match(notice ?? "", /alice, who started the run\./);
  });

  it("notifies also when the merge closed the item, so that the tracker names nobody", async () => {
    const w = await merged();
    await w.tracker.closeIfOpen("1");
    report(w, "check", "failure");
    assert.equal((await close(w)).code, 0);
    assert.equal(mark(w).startedBy, null);
    assert.match(notices(w)[0] ?? "", /Whoever started the run\./);
  });

  it("reports at once, while another check still runs", async () => {
    const w = await merged();
    report(w, "check", "failure");
    report(w, "guards", "pending");
    assert.equal((await close(w)).code, 0);
    assert.equal(bugs(w).length, 1);
  });

  it("puts the text of the host into the bug as text, and only a plain https address as a link", async () => {
    for (const link of [
      "https://x/> @alice",
      "http://ci.example/runs/7",
      "javascript:alert(1)",
    ]) {
      const w = await merged();
      report(w, "a <b>@alice</b> check", "failure", MERGE, link);
      assert.equal((await close(w)).code, 0);
      const { description } = await w.tracker.read("2");
      assert.doesNotMatch(description, /<b>|(?<!<span>)@|- Check 1: /, link);
      assert.ok(description.includes(`<${PULL}>`));
    }
  });

  it("does not take another account's text with the attempt for its own bug or notice", async () => {
    const w = await merged();
    report(w, "check", "pending");
    assert.equal((await close(w)).code, AGAIN_EXIT);
    const { attempt } = mark(w);
    const at = new Date(TAKE_NOW.getTime() + 1000).toISOString();
    w.tracker.addItem({
      title: "Mine",
      description: attempt,
      actor: "mallory",
      at,
    });
    w.tracker.addComment("1", `Default branch red? ${attempt}`, "mallory", at);
    const [own = ""] = traces(w);
    w.host.addComment("1", "mallory", at, own);
    report(w, "check", "failure");
    assert.equal((await close(w)).code, 0);
    assert.equal((await close(w)).code, 0);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);
    // The copy on the pull request brings no second comment of winch.
    assert.equal(traces(w).length, 2);
  });

  it("is not misled by its own account quoting the attempt on the item", async () => {
    const w = await merged();
    report(w, "check", "pending");
    assert.equal((await close(w)).code, AGAIN_EXIT);
    w.tracker.addComment(
      "1",
      `Closed as ${mark(w).attempt}`,
      "winch",
      TAKE_NOW.toISOString(),
    );
    report(w, "check", "failure");
    for (let call = 0; call < 2; call += 1) {
      assert.equal((await close(w)).code, 0);
      assert.equal(bugs(w).length, 1);
      assert.equal(notices(w).length, 1);
    }
  });

  it("takes the author of the comment it wrote, when the attempt was quoted between the mark and that comment", async () => {
    const w = await merged();
    report(w, "check", "failure");
    const quoted = interrupted<CodeHost>(w.host, "writeComment", () => {
      const at = TAKE_NOW.toISOString();
      w.host.addComment("1", "mallory", at, `see ${mark(w).attempt}`);
    });
    assert.equal((await close(w, w.tracker, quoted)).code, 0);
    assert.equal((await close(w)).code, 0);
    assert.equal((await close(w)).code, 0);
    assert.equal(traces(w).length, 2);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);

    // With winch's comment deleted only the quotation is left: the call that writes the comment
    // anew has to find the bug and the notice as its own.
    const comments = w.host.pulls[0]?.comments ?? [];
    comments.splice(
      comments.findIndex((comment) => comment.body.includes("**Mark:**")),
      1,
    );
    assert.equal(traces(w).length, 1);
    assert.equal((await close(w)).code, 0);
    assert.equal(traces(w).length, 2);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);
  });

  it("takes the author of the comment it wrote also when another account copied its whole form before", async () => {
    const w = await merged();
    report(w, "check", "failure");
    const copied = interrupted<CodeHost>(w.host, "writeComment", () => {
      const { attempt } = mark(w);
      const at = TAKE_NOW.toISOString();
      const form = EARLIER_TRACE.replace(EARLIER, attempt);
      w.host.addComment("1", "mallory", at, form);
      w.tracker.addItem({
        title: "Mine",
        description: attempt,
        actor: "mallory",
        at,
      });
    });
    assert.equal((await close(w, w.tracker, copied)).code, 0);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);
  });

  it("exits 3 while the host does not list its own comment yet, and the next call reports", async () => {
    const w = await merged();
    report(w, "check", "failure");
    const behind = new Proxy<CodeHost>(w.host, {
      get(object, name) {
        if (name === "commentsSince") return async () => [];
        const value = Reflect.get(object, name, object);
        return typeof value === "function" ? value.bind(object) : value;
      },
    });
    const unlisted =
      /: check did not pass on a{40}, and the code host does not list winch's own comment on .* yet, so winch cannot tell yet whether it opened a bug already; nothing more was written\. Run winch close 1 again later: once the comment is listed, it reports the check\n$/;
    const first = await close(w, w.tracker, behind);
    assert.equal(first.code, 3);
    assert.match(first.stderr, unlisted);
    assert.deepEqual([bugs(w), notices(w)], [[], []]);

    assert.equal((await close(w)).code, 0);
    assert.equal(traces(w).length, 1);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);

    // The same with the bug there already: a person deleted the comment, and it is written anew.
    w.host.pulls[0]?.comments.pop();
    const anew = await close(w, w.tracker, behind);
    assert.equal(anew.code, 3);
    assert.match(anew.stderr, unlisted);
    assert.equal((await close(w)).code, 0);
    assert.equal(traces(w).length, 1);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);
  });

  it("opens no bug when no account is named for its own comment", async () => {
    const w = await merged();
    assert.equal((await close(w)).code, 0);
    const own = w.host.pulls[0]?.comments.at(-1);
    assert.ok(own);
    own.author = null;
    report(w, "check", "failure");
    const result = await close(w);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /cannot tell whether it opened a bug already; .* Calling again does not help: a person has to report it\n$/,
    );
    assert.deepEqual(bugs(w), []);
  });

  it("asks for the comments once when its own has no author", async () => {
    const w = await merged();
    assert.equal((await close(w)).code, 0);
    const own = w.host.pulls[0]?.comments.at(-1);
    assert.ok(own);
    own.author = null;
    report(w, "check", "failure");
    let asked = 0;
    const counted = interrupted<CodeHost>(w.host, "commentsSince", () => {
      asked += 1;
    });
    assert.equal((await close(w, w.tracker, counted)).code, 1);
    assert.equal(asked, 1);
  });
});

describe("a call that died (#70)", () => {
  const WRITES = [
    ["tracker", "linkPullRequest"],
    ["tracker", "closeIfOpen"],
    ["tracker", "clearSignal"],
    ["host", "writeComment"],
    ["host", "requiredChecks"],
    ["tracker", "openItem"],
    ["tracker", "postEvent"],
  ] as const;
  for (const [side, operation] of WRITES) {
    for (const when of ["before", "after"] as const) {
      it(`${when} ${operation}: the next call finds the mark and adds only what is missing, with exit 0`, async () => {
        const w = await merged();
        report(w, "check", "failure");
        const died =
          side === "tracker"
            ? await close(w, dying<Tracker>(w.tracker, operation, when))
            : await close(
                w,
                w.tracker,
                dying<CodeHost>(w.host, operation, when),
              );
        assert.equal(died.code, 1);
        assert.match(died.stderr, new RegExp(`died ${when} ${operation}`));
        const { refs } = written(w);
        assert.match(refs, new RegExp(REF));

        assert.equal((await close(w)).code, 0);
        assert.equal(written(w).refs, refs);
        assert.equal(traces(w).length, 1);
        assert.equal(bugs(w).length, 1);
        assert.equal(notices(w).length, 1);
        assert.deepEqual(w.tracker.links("1"), [{ url: PULL }]);
        assert.equal((await w.tracker.read("1")).closed, true);
        assert.equal(await carriesNeedsHuman(w), false);
      });
    }
  }

  it("is gone on with although another account quoted the attempt on the pull request since", async () => {
    const w = await merged();
    report(w, "check", "failure");
    const died = dying<Tracker>(w.tracker, "linkPullRequest", "before");
    assert.equal((await close(w, died)).code, 1);
    const { attempt } = mark(w);
    for (const text of [
      `see ${attempt}`,
      `Why?\n\n### Item 1 is closed after the merge\n\n- **Attempt:** ${attempt}\n`,
    ]) {
      w.host.addComment("1", "mallory", TAKE_NOW.toISOString(), text);
    }
    for (let call = 0; call < 3; call += 1) {
      assert.equal((await close(w)).code, 0);
    }
    assert.equal((await w.tracker.read("1")).closed, true);
    assert.equal(
      w.host.pulls[0]?.comments.filter(
        (comment) =>
          comment.author === "winch" && comment.body.includes(attempt),
      ).length,
      1,
    );
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);
  });

  it("without its comment on the pull request: the next call closes an item opened again and clears needs-human", async () => {
    const w = await merged();
    assert.equal((await close(w)).code, 0);
    w.host.pulls[0]?.comments.pop();
    w.tracker.reopen("1");
    await w.tracker.setSignal("1", "needs-human");
    assert.equal((await close(w)).code, 0);
    assert.equal((await w.tracker.read("1")).closed, true);
    assert.equal(await carriesNeedsHuman(w), false);
    assert.equal(traces(w).length, 1);
  });

  it("knows its comment also when the host gives it back with other line ends", async () => {
    const w = await merged();
    assert.equal((await close(w)).code, 0);
    const own = w.host.pulls[0]?.comments.at(-1);
    assert.ok(own);
    own.body = own.body.replaceAll("\n", "\r\n");
    w.tracker.reopen("1");
    assert.equal((await close(w)).code, 0);
    assert.equal((await w.tracker.read("1")).closed, false);
    assert.equal(traces(w).length, 1);
  });

  it("finds what it wrote also when the clocks of the hosts are behind its own", async () => {
    const w = await merged();
    report(w, "check", "failure");
    // The stand-ins write at noon; the first call's clock is almost a day ahead of them.
    w.now = new Date(TAKE_NOW.getTime() + DAY - 60_000);
    assert.equal((await close(w)).code, 0);
    assert.equal((await close(w)).code, 0);
    assert.equal(traces(w).length, 1);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);
  });
});

describe("checks that are not finished (#70)", () => {
  async function closedWith(
    checks: Array<[string, "success" | "failure" | "pending", string?]>,
    later = 0,
  ) {
    const w = await merged();
    for (const [name, conclusion, commit] of checks) {
      report(w, name, conclusion, commit);
    }
    if (later > 0) {
      assert.equal((await close(w)).code, AGAIN_EXIT);
      w.now = new Date(TAKE_NOW.getTime() + later);
    }
    const result = await close(w);
    assert.deepEqual(bugs(w), []);
    assert.equal((await w.tracker.read("1")).closed, true);
    assert.equal(traces(w).length, 1);
    return result;
  }

  it("exits 3 for one that still runs, also after the window", async () => {
    for (const later of [0, 10 * ABSENT_WINDOW_MS]) {
      const result = await closedWith([["check", "pending"]], later);
      assert.equal(result.code, 3);
      assert.match(result.stderr, /not finished: check is still running\. /);
    }
  });

  it("exits 3 for one that reported on the pull request only, until the window has passed", async () => {
    const checks: Parameters<typeof closedWith>[0] = [
      ["check", "success"],
      ["check", "success", HEAD],
      ["guards", "success", HEAD],
    ];
    for (const later of [0, ABSENT_WINDOW_MS - 1]) {
      const result = await closedWith(checks, later);
      assert.equal(result.code, 3);
      assert.match(result.stderr, /not finished: guards has not reported\. /);
    }
    const result = await closedWith(checks, ABSENT_WINDOW_MS);
    assert.equal(result.code, 0);
    assert.match(
      result.stderr,
      /^winch close: not checked on a{40}: guards, required on the pull request, did not report there within 30 minutes; .*\n$/,
    );
  });

  it("exits 0 when every one passed, and when none is required", async () => {
    for (const checks of [
      [
        ["check", "success"],
        ["check", "success", HEAD],
      ],
      [],
    ] as Array<Parameters<typeof closedWith>[0]>) {
      const result = await closedWith(checks);
      assert.deepEqual([result.code, result.stderr], [0, ""]);
    }
  });
});

describe("a pull request winch close does not close the item for (#70)", () => {
  async function refused(w: World, code: number, said: RegExp) {
    const before = await everything(w);
    const result = await close(w);
    assert.equal(result.code, code);
    assert.match(result.stderr, said);
    assert.equal(result.stdout, "");
    assert.deepEqual(await everything(w), before);
  }

  it("closed without a merge: exit 0, said on stderr, nothing changed", async () => {
    const w = await world();
    w.host.close("1");
    await refused(w, 0, /closed without a merge, so item 1 stays as it is/);
    assert.ok((await w.tracker.read("1")).signals.includes("needs-human"));
  });

  it("open: exit 1 and nothing changed", async () => {
    await refused(await world(), 1, /pull\/1 is open: /);
  });

  it("merged into another branch, from a fork, or without a merge commit", async () => {
    for (const [change, said] of [
      [
        { base: "next" },
        /merged into "next", not into the default branch main/,
      ],
      [{ fromFork: true }, /comes from a fork/],
      [{ mergeCommit: "" }, /names no merge commit/],
    ] as const) {
      const w = await merged();
      Object.assign(w.host.pulls[0] ?? {}, change);
      await refused(w, 1, said);
    }
  });

  it("an item whose record names no pull request, is missing or belongs to another item", async () => {
    for (const [record, said] of [
      [serializeRecord(emptyRecord("1")), /names none/],
      [null, /is not a file/],
      [recordWithPull("1", "2"), /belongs to item 2/],
    ] as const) {
      const w = await world(record);
      w.host.merge("1", MERGE);
      await refused(w, 1, said);
    }
  });

  it("an item that no run left a folder of, on a branch or on the default branch", async () => {
    const w = await world();
    git(w.r.origin, "branch", "--quiet", "-D", BRANCH);
    await refused(w, 1, /has no folder of the item in \.winch\/items; /);
  });

  it("an item under way whose folder on the default branch names an earlier, merged one", async () => {
    const w = await merged();
    seedBranch(w.r, {
      [`${ITEM_DIR}/execution-record.json`]: serializeRecord(emptyRecord("1")),
    });
    await refused(w, 1, /on winch\/1-add-a-greeting names none/);
  });
});

describe("the mark of an item closed by a merge (#70)", () => {
  const MARK: ClosedMark = {
    item: "1",
    pullRequest: { id: "1", url: PULL },
    mergeCommit: MERGE,
    attempt: "00000000-0000-4000-8000-000000000001",
    at: TAKE_NOW.toISOString(),
    startedBy: null,
  };
  const OTHER = { ...MARK, attempt: "00000000-0000-4000-8000-000000000002" };

  /** The tracker of a call whose mark comes second: another's is pushed right before its own. */
  const overtaken = (w: World, other: ClosedMark) =>
    // The origin of the signal is read between the look for the mark and its push.
    interrupted<Tracker>(w.tracker, "signalOrigin", () =>
      pushMark(w.r.work, other, gitEnv),
    );

  it("has a ref git takes for any reference, another one for each", () => {
    const items = [
      "1",
      "PROJ-1",
      "a b",
      "a..b",
      "a:b",
      "a.lock",
      "a/b",
      "a%2Fb",
    ];
    items.push(".a", "a.", "@{", "a~^?*[\\", "é", "\n", "-x", "a_b", "a-b");
    items.push("\x010", "\x10");
    const refs = items.map(markRef);
    assert.equal(refs[0], REF);
    assert.equal(refs[6], "refs/winch/closed/a%2Fb");
    assert.equal(new Set(refs).size, items.length);
    for (const ref of refs) {
      git(process.cwd(), "check-ref-format", ref);
      assert.equal(ref.split("/").length, 4, ref);
    }
  });

  it("is read back from origin as it was pushed, for a reference git would refuse", () => {
    const r = makeRepos({ [SETUP_PATH]: MAIN_SETUP });
    repos.push(r);
    const odd = { ...MARK, item: "a b..c:d/e.lock", startedBy: "alice" };
    assert.equal(readMark(r.work, odd.item, gitEnv), null);
    pushMark(r.work, odd, gitEnv);
    assert.deepEqual(readMark(r.work, odd.item, gitEnv), {
      ref: markRef(odd.item),
      mark: odd,
    });
  });

  it("differs in its commit for each attempt, and a plain push of another to the ref is refused", () => {
    const r = makeRepos({ [SETUP_PATH]: MAIN_SETUP });
    repos.push(r);
    // The same second for both, so only the attempt can make the commits differ.
    const env = {
      ...gitEnv,
      GIT_AUTHOR_DATE: "2026-12-01T12:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-01T12:00:00Z",
    };
    pushMark(r.work, MARK, env);
    const first = git(r.origin, "rev-parse", REF);
    assert.throws(() => pushMark(r.work, OTHER, env), /cannot push the mark/);
    assert.equal(git(r.origin, "rev-parse", REF), first);
    assert.deepEqual(readMark(r.work, "1", gitEnv)?.mark, MARK);
  });

  it("pushed by another call at the same moment: exit 3, the item called closed, and nothing written", async () => {
    const w = await merged();
    const result = await close(w, overtaken(w, MARK));
    assert.equal(result.code, 3);
    assert.match(result.stderr, /item 1 is already closed by another call/);
    assert.deepEqual(traces(w), []);
    assert.equal((await w.tracker.read("1")).closed, false);
    assert.deepEqual(mark(w), MARK);

    // That call died right after its push: the next one does all the rest.
    const next = await close(w);
    assert.deepEqual([next.code, next.stderr], [0, ""]);
    assert.deepEqual(mark(w), MARK);
    assert.equal(traces(w).length, 1);
    assert.ok(traces(w)[0]?.includes(MARK.attempt));
    assert.equal((await w.tracker.read("1")).closed, true);
  });

  it("pushed first by a call for another merge, or unreadable: exit 1 and nothing written", async () => {
    for (const [other, said] of [
      [{ ...MARK, mergeCommit: "b".repeat(40) }, /the mark of another merge/],
      [{ ...MARK, attempt: "a" }, /holds no mark winch can read/],
    ] as const) {
      const w = await merged();
      const { items, pulls } = written(w);
      const result = await close(w, overtaken(w, other));
      assert.equal(result.code, 1);
      assert.match(result.stderr, said);
      const after = written(w);
      assert.deepEqual([after.items, after.pulls], [items, pulls]);
      const item = await w.tracker.read("1");
      assert.deepEqual([item.closed, item.signals.length], [false, 3]);
    }
  });

  it("that origin does not take, with none there: exit 1 and nothing written", async () => {
    const w = await merged();
    git(
      w.r.work,
      "config",
      "remote.origin.pushurl",
      join(w.r.work, "no-such-remote.git"),
    );
    const before = await everything(w);
    const result = await close(w);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /cannot push the mark of item 1 to origin/);
    assert.deepEqual(await everything(w), before);
  });

  it("of another merge, or that winch cannot read: exit 1, and it is not written over", async () => {
    for (const [other, said] of [
      [{ ...MARK, mergeCommit: "b".repeat(40) }, /the mark of another merge/],
      [
        { ...MARK, pullRequest: { id: "9", url: `${PULL}9` } },
        /the mark of another merge/,
      ],
      [
        { ...MARK, pullRequest: { id: "9", url: PULL } },
        /the mark of another merge/,
      ],
      [{ ...MARK, attempt: "a" }, /holds no mark winch can read/],
    ] as const) {
      const w = await merged();
      pushMark(w.r.work, other, gitEnv);
      const before = await everything(w);
      const result = await close(w);
      assert.equal(result.code, 1);
      assert.match(result.stderr, said);
      assert.deepEqual(await everything(w), before);
      assert.equal(marks(w), REF);
    }
  });

  it("is unreadable when the ref holds no file, another item's mark or no mark's text", () => {
    const r = makeRepos({ [SETUP_PATH]: MAIN_SETUP });
    repos.push(r);
    const place = (name: string, text: string) => {
      const dir = mkdtempSync(join(r.root, "mark-"));
      git(r.root, "clone", "--quiet", r.origin, dir);
      git(dir, "switch", "--quiet", "--orphan", "mark");
      writeFile(join(dir, name), text);
      git(dir, "add", "--all");
      git(dir, "commit", "--quiet", "-m", "A mark by hand");
      git(dir, "push", "--quiet", "origin", `+HEAD:${REF}`);
    };
    const whole = { format: "winch-closed-item", version: 1, ...MARK };
    place("closed.json", JSON.stringify(whole));
    assert.deepEqual(readMark(r.work, "1", gitEnv), { ref: REF, mark: MARK });
    for (const [name, text] of [
      ["other.json", JSON.stringify(whole)],
      ["closed.json", "not JSON"],
      ["closed.json", "null"],
      ["closed.json", JSON.stringify({ ...whole, item: "2" })],
      ["closed.json", JSON.stringify({ ...whole, version: 2 })],
      ["closed.json", JSON.stringify({ ...whole, at: "noon" })],
      ...[
        { format: "another" },
        { pullRequest: null },
        { pullRequest: { id: 1, url: PULL } },
        { pullRequest: { id: "1" } },
        { mergeCommit: null },
        { attempt: null },
        { at: 0 },
        { startedBy: 1 },
      ].map(
        (change) =>
          ["closed.json", JSON.stringify({ ...whole, ...change })] as const,
      ),
    ] as const) {
      place(name, text);
      assert.deepEqual(
        readMark(r.work, "1", gitEnv),
        { ref: REF, mark: null },
        text,
      );
    }
  });
});

describe("a merge that brought the tested tree is not waited for (#187)", () => {
  interface Real {
    w: World;
    head: string;
    merge: string;
  }

  /** The head and the squash commit are real commits of origin, which serves a commit by its hash. */
  async function real(moveMain = false): Promise<Real> {
    const w = await world();
    git(w.r.origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    if (moveMain) {
      const dir = mkdtempSync(join(w.r.root, "other-"));
      git(w.r.root, "clone", "--quiet", w.r.origin, dir);
      writeFile(join(dir, "other.txt"), "another commit\n");
      git(dir, "add", "--all");
      git(dir, "commit", "--quiet", "-m", "Another commit");
      git(dir, "push", "--quiet", "origin", "HEAD:main");
    }
    const head = git(w.r.origin, "rev-parse", BRANCH).trim();
    squash(w.r);
    const merge = git(w.r.origin, "rev-parse", "main").trim();
    w.host.merge("1", merge);
    const pull = w.host.pulls[0];
    assert.ok(pull);
    pull.head = head;
    w.host.requiredNames = ["check"];
    return { w, head, merge };
  }

  const YES = (merge: string, head: string, names = "check") =>
    `Close: ${merge} holds the tree of ${head}, on which the required checks passed (${names}); the checks of the merge commit are not waited for\n`;
  const NO = (merge: string, reason: string) =>
    `Close: the checks of ${merge} are waited for: ${reason}\n`;

  it("exits 0 on the first call while no check reported on the merge commit, and while one runs", async () => {
    for (const running of [false, true]) {
      const { w, head, merge } = await real();
      report(w, "check", "success", head);
      if (running) report(w, "check", "pending", merge);
      const result = await close(w);
      assert.deepEqual(
        [result.code, result.stderr, result.stdout.split("\n").slice(1)],
        [0, "", [YES(merge, head).trimEnd(), ""]],
      );
      assert.deepEqual(bugs(w), []);
      assert.equal(traces(w).length, 1);
    }
  });

  it("names every required check, sorted", async () => {
    const { w, head, merge } = await real();
    w.host.requiredNames = ["guards", "check"];
    report(w, "guards", "success", head);
    report(w, "check", "success", head);
    const result = await close(w);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.endsWith(YES(merge, head, "check, guards")));
  });

  it("still reports a check that failed on the merge commit, once", async () => {
    const { w, head, merge } = await real();
    report(w, "check", "success", head);
    report(w, "check", "failure", merge);
    const result = await close(w);
    assert.equal(result.code, 0);
    assert.match(result.stderr, /is red after the merge/);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);
    assert.equal((await close(w)).code, 0);
    assert.equal(bugs(w).length, 1);
    assert.equal(notices(w).length, 1);
  });

  it("decides anew on each call: the mark is not extended and nothing is written", async () => {
    const { w, head } = await real();
    report(w, "check", "success", head);
    await close(w);
    const before = await everything(w);
    assert.equal((await close(w)).code, 0);
    assert.deepEqual(await everything(w), before);
  });

  describe("each no goes on as before, with its reason on stdout", () => {
    it("main moved before the squash", async () => {
      const { w, head, merge } = await real(true);
      report(w, "check", "success", head);
      const result = await close(w);
      assert.equal(result.code, 3);
      assert.ok(
        result.stdout.endsWith(
          NO(
            merge,
            `its tree is not the tree of the head ${head}, which the checks ran on`,
          ),
        ),
      );
      assert.match(result.stderr, /not finished: check has not reported\. /);
    });

    it("a required check failed on the head", async () => {
      const { w, head, merge } = await real();
      report(w, "check", "failure", head);
      const result = await close(w);
      assert.equal(result.code, 3);
      assert.ok(
        result.stdout.endsWith(
          NO(merge, `check did not pass on the head ${head}`),
        ),
      );
    });

    it("a required check is pending on the head", async () => {
      const { w, head, merge } = await real();
      report(w, "check", "pending", head);
      const result = await close(w);
      assert.ok(
        result.stdout.endsWith(
          NO(merge, `check did not pass on the head ${head}`),
        ),
      );
      assert.equal(result.code, 3);
    });

    it("a required check has not reported on the head", async () => {
      const { w, head, merge } = await real();
      const result = await close(w);
      assert.ok(
        result.stdout.includes(
          NO(merge, `check has not reported on the head ${head}`),
        ),
      );
      // Today's behaviour: nothing reported on the head, so nothing is waited for.
      assert.deepEqual(
        [result.code, result.stderr, result.stdout.split("\n").at(-2)],
        [0, "", `Close: no required check reported on ${merge}`],
      );
    });

    it("no check is required", async () => {
      const { w, merge } = await real();
      w.host.requiredNames = [];
      const result = await close(w);
      assert.ok(result.stdout.includes(NO(merge, "no check is required")));
      assert.deepEqual(
        [result.code, result.stderr, result.stdout.split("\n").at(-2)],
        [0, "", `Close: no required check reported on ${merge}`],
      );
    });

    it("origin does not have the merge commit, or the head", async () => {
      for (const which of ["merge", "head"] as const) {
        const { w, head, merge } = await real();
        report(w, "check", "success", which === "head" ? HEAD : head);
        const pull = w.host.pulls[0];
        assert.ok(pull);
        if (which === "head") pull.head = HEAD;
        else w.host.merge("1", MERGE);
        const result = await close(w);
        const said = result.stdout.split("\n").at(-2) ?? "";
        assert.match(
          said,
          new RegExp(
            `^Close: the checks of ${which === "head" ? merge : MERGE} are waited for: the trees cannot be compared: .+`,
          ),
        );
        assert.notEqual(result.code, 1);
        // Today's behaviour: check reported on the head and not on the merge commit, so it is waited for.
        assert.equal(result.code, 3);
        assert.match(result.stderr, /not finished: check has not reported\. /);
      }
    });

    it("the code host fails to give the checks of the head", async () => {
      const { w, merge } = await real();
      w.host.fail("checks");
      const result = await close(w);
      assert.match(
        result.stdout,
        new RegExp(
          `Close: the checks of ${merge} are waited for: the checks of the head cannot be read: .+\n`,
        ),
      );
      assert.deepEqual(
        [result.code, result.stderr, result.stdout.split("\n").at(-2)],
        [0, "", `Close: no required check reported on ${merge}`],
      );
      // Today's path follows the no line directly.
      assert.match(
        result.stdout,
        new RegExp(
          `the checks of the head cannot be read: .+\nClose: no required check reported on ${merge}\n$`,
        ),
      );
    });
  });
});
