import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { markRef } from "../src/close.ts";
import { emptyRecord, serializeRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RecordedExchange,
  RecordedFetch,
} from "./helpers/recorded-fetch.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import { standInAgent } from "./helpers/standin-agent.ts";
import {
  BRANCH,
  DESCRIPTION,
  envWith,
  type FaultyTracker,
  githubOrigin,
  ITEM_DIR,
  journalOf,
  onOrigin,
  seedBranch,
  TAKE_NOW,
  takenRequirements,
  trackerWith,
  winch,
} from "./helpers/step-run.ts";

// The take (#38): nothing starts on an item nobody accepted, and what the steps are held to is
// fixed at the take, in requirements.md on the item branch.

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "winch-take-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const READY_REFUSAL =
  "item 1 does not carry the ready signal (the label winch:ready): nobody accepted it, so winch starts nothing on it; whoever accepts it sets the signal";

/** The setup of these tests: `winch run` needs the limits that end its loops. */
const SETUP = `${MAIN_SETUP}limits: { rounds: 3, fix-attempts: 2 }\n`;

/** A description without the criteria field: what the item asks for, but no "Done when". */
const NO_CRITERIA = "### What\n\nSay hello.";

const COMMANDS = [
  ["winch run", ["run", "1"]],
  ["winch step", ["step", "plan", "1"]],
] as const;

interface World {
  r: Repos;
  tracker: FaultyTracker;
  host: MemoryHost;
}

function world(description?: string, setup = SETUP): World {
  const r = makeRepos({ [SETUP_PATH]: setup });
  repos.push(r);
  return {
    r,
    tracker: trackerWith(false, description),
    host: new MemoryHost(),
  };
}

/** `winch` with the in-memory tracker and host, the stand-in agent, and the tests' clock. */
async function winchIn(
  w: World,
  args: readonly string[],
  extra: { steps?: Record<string, never> } = {},
  arrange: (bin: string) => void = () => {},
) {
  const agent = standInAgent(scratch, { artifact: "write" });
  arrange(agent.bin);
  const result = await winch([...args], {
    cwd: w.r.work,
    env: envWith(agent.bin),
    tracker: () => w.tracker,
    host: () => w.host,
    now: () => TAKE_NOW,
    ...extra,
  });
  return { ...result, agent };
}

/** What git, the working tree and the journal hold, to compare before and after a refusal. */
function gitState(r: Repos) {
  return {
    origin: git(r.origin, "for-each-ref", "--format=%(refname) %(objectname)"),
    work: git(r.work, "for-each-ref", "--format=%(refname) %(objectname)"),
    head: git(r.work, "symbolic-ref", "HEAD"),
    status: git(r.work, "status", "--porcelain", "--untracked-files=all"),
  };
}

function assertNothingMade(r: Repos, before: ReturnType<typeof gitState>) {
  assert.deepEqual(gitState(r), before);
  assert.doesNotMatch(before.origin + before.work, /refs\/heads\/winch\//);
  assert.equal(existsSync(join(r.work, ".winch", "items")), false);
  assert.equal(existsSync(journalOf(r.work)), false);
}

function bodies(w: World): string[] {
  return w.tracker.comments("1").map((comment) => String(comment.body));
}

async function signals(w: World) {
  return (await w.tracker.read("1")).signals;
}

describe("the take refuses an item nobody accepted (#38)", () => {
  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: exit 1 and one sentence, and no branch, folder, commit, event or signal`, async () => {
      const w = world();
      await w.tracker.clearSignal("1", "ready");
      const before = gitState(w.r);
      const result = await winchIn(w, args);
      assert.equal(result.code, 1);
      assert.equal(result.stderr, `${prefix}: ${READY_REFUSAL}\n`);
      assertNothingMade(w.r, before);
      assert.deepEqual(bodies(w), []);
      assert.deepEqual(await signals(w), ["run"]);
      assert.equal(existsSync(result.agent.recordPath), false);
    });
  }

  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: lets a taken item that lost ready go on: it was accepted when it was taken`, async () => {
      const w = world();
      seedBranch(w.r, {
        [`${ITEM_DIR}/requirements.md`]: takenRequirements(),
      });
      await w.tracker.clearSignal("1", "ready");
      const result = await winchIn(w, args);
      assert.doesNotMatch(result.stderr, /ready signal/);
      assert.doesNotMatch(result.stdout, /^Take:/m);
      if (args[0] === "run") {
        assert.match(result.stdout, /^Run: plan for item 1$/m);
        assert.match(result.stdout, /^Outcome: completed$/m);
      } else {
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /^Outcome: completed$/m);
      }
    });
  }

  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: an item folder on the default branch without a branch of the item is no take`, async () => {
      // A reopened item: its pull request merged the folder, and its branch is gone.
      const r = makeRepos({
        [SETUP_PATH]: SETUP,
        [`${ITEM_DIR}/requirements.md`]: takenRequirements("an earlier take"),
      });
      repos.push(r);
      const w: World = { r, tracker: trackerWith(), host: new MemoryHost() };
      await w.tracker.clearSignal("1", "ready");
      const before = gitState(r);
      const refused = await winchIn(w, args);
      assert.equal(refused.code, 1);
      assert.equal(refused.stderr, `${prefix}: ${READY_REFUSAL}\n`);
      assert.deepEqual(gitState(r), before);
      assert.doesNotMatch(before.origin + before.work, /refs\/heads\/winch\//);
      assert.equal(existsSync(refused.agent.recordPath), false);

      // Accepted again, it is taken anew, and the take writes over the earlier file.
      await w.tracker.setSignal("1", "ready");
      const taken = await winchIn(
        w,
        args,
        args[0] === "run" ? { steps: {} } : {},
      );
      assert.match(taken.stdout, /^Take: item 1, 1 criterion /m);
      assert.equal(
        `${onOrigin(r, `${ITEM_DIR}/requirements.md`)}\n`,
        takenRequirements(),
      );
    });
  }

  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: an item branch a merge commit brought into the default branch, left on origin, is no take`, async () => {
      const w = world();
      seedBranch(w.r, {
        [`${ITEM_DIR}/requirements.md`]: takenRequirements("an earlier take"),
      });
      mergeIntoMain(w.r, "--no-ff");
      await w.tracker.clearSignal("1", "ready");
      const origin = gitState(w.r).origin;
      const refused = await winchIn(w, args);
      assert.equal(refused.code, 1);
      assert.equal(refused.stderr, `${prefix}: ${READY_REFUSAL}\n`);
      // Nothing made: origin as it was, and no branch of the item in this clone.
      assert.equal(gitState(w.r).origin, origin);
      assert.doesNotMatch(gitState(w.r).work, /refs\/heads\/winch\//);
      assert.deepEqual(bodies(w), []);
      assert.equal(existsSync(refused.agent.recordPath), false);

      await w.tracker.setSignal("1", "ready");
      const taken = await winchIn(
        w,
        args,
        args[0] === "run" ? { steps: {} } : {},
      );
      assert.match(taken.stdout, /^Take: item 1, 1 criterion /m);
      assert.equal(
        `${onOrigin(w.r, `${ITEM_DIR}/requirements.md`)}\n`,
        takenRequirements(),
      );
    });
  }

  it("winch run: a reopened item after a squash merge with its branch left on origin stays taken, silently; the manual way takes it anew (stage 3, candidate 22)", async () => {
    const w = world();
    const earlier = takenRequirements("an earlier take");
    seedBranch(w.r, {
      [`${ITEM_DIR}/requirements.md`]: earlier,
      [`${ITEM_DIR}/plan.md`]: "# An earlier plan\n",
    });
    mergeIntoMain(w.r, "--squash");
    await w.tracker.clearSignal("1", "ready");

    // Today: the earlier branch keeps the item taken. ready is not asked, the earlier
    // requirements stay, and the run goes on past plan on the earlier plan.md; nothing says so.
    const today = await winchIn(w, ["run", "1"], { steps: {} });
    assert.equal(today.code, 1);
    assert.doesNotMatch(today.stderr, /ready signal/);
    assert.doesNotMatch(today.stdout, /^Take:/m);
    assert.match(today.stderr, /reached plan-review \(round 1\), /);
    assert.equal(`${onOrigin(w.r, `${ITEM_DIR}/requirements.md`)}\n`, earlier);

    // By hand, step 1: delete the item branch on origin and in this clone. The item is taken
    // anew (refused without ready, taken with it), but the earlier plan.md on the default branch
    // still counts, so the run goes past plan again.
    const dropBranch = () => {
      git(w.r.work, "switch", "--quiet", "--detach", "origin/main");
      git(w.r.work, "branch", "--quiet", "-D", BRANCH);
      git(w.r.origin, "branch", "--quiet", "-D", BRANCH);
    };
    dropBranch();
    const unready = await winchIn(w, ["run", "1"], { steps: {} });
    assert.equal(unready.stderr, `winch run: ${READY_REFUSAL}\n`);
    await w.tracker.setSignal("1", "ready");
    const anew = await winchIn(w, ["run", "1"], { steps: {} });
    assert.match(anew.stdout, /^Take: item 1, 1 criterion /m);
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/requirements.md`)}\n`,
      takenRequirements(),
    );
    assert.match(anew.stderr, /reached plan-review \(round 1\), /);

    // Step 2: delete the branch again and remove the earlier folder from the default branch.
    // The item is taken anew in a folder of its own, and the run plans it.
    dropBranch();
    const dir = mkdtempSync(join(w.r.root, "remove-"));
    git(w.r.root, "clone", "--quiet", w.r.origin, dir);
    git(dir, "rm", "--quiet", "-r", ITEM_DIR);
    git(dir, "commit", "--quiet", "-m", "Remove the earlier folder of item 1");
    git(dir, "push", "--quiet", "origin", "HEAD:main");
    git(w.r.work, "fetch", "--quiet", "origin");
    git(w.r.work, "switch", "--quiet", "--detach", "origin/main");
    const fresh = await winchIn(w, ["run", "1"], { steps: {} });
    assert.match(fresh.stdout, /^Take: item 1, 1 criterion /m);
    assert.match(
      fresh.stderr,
      /reached plan, and this winch does not have the step plan yet/,
    );
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/requirements.md`)}\n`,
      takenRequirements(),
    );
    assert.throws(() => onOrigin(w.r, `${ITEM_DIR}/plan.md`));
  });

  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: a take whose push failed is pushed by the next start, before any step or station, which then clears needs-human`, async () => {
      const w = world();
      await w.tracker.setSignal("1", "needs-human");
      git(
        w.r.work,
        "config",
        "remote.origin.pushurl",
        join(w.r.work, "no-such-remote.git"),
      );
      const extra = args[0] === "run" ? { steps: {} } : {};
      const failed = await winchIn(w, args, extra);
      assert.equal(failed.code, 1);
      assert.match(
        failed.stderr,
        /the take of item 1 is committed on winch\/1-add-a-greeting at [0-9a-f]+ in this clone only, and the working tree is on it: cannot push /,
      );
      // Cleared only once origin holds the take.
      assert.ok((await signals(w)).includes("needs-human"));
      assert.equal(existsSync(failed.agent.recordPath), false);
      const take = git(w.r.work, "rev-parse", BRANCH);

      git(w.r.work, "config", "--unset", "remote.origin.pushurl");
      const next = await winchIn(w, args, extra);
      assert.match(
        next.stdout,
        new RegExp(
          `^Take: item 1, taken in this clone only until now, pushed at ${take}$`,
          "m",
        ),
      );
      assert.doesNotMatch(next.stdout, /^Take: item 1, 1 criterion/m);
      assert.ok(
        git(w.r.origin, "log", "--format=%H", BRANCH)
          .split("\n")
          .includes(take),
      );
      assert.deepEqual(await signals(w), ["ready", "run"]);
      if (args[0] === "run") {
        // No station ran: the run stopped where it reached plan, which these steps lack.
        assert.equal(next.code, 1);
        assert.doesNotMatch(next.stdout, /^Run: /m);
      } else {
        assert.equal(next.code, 0, next.stderr);
        const lines = next.stdout.split("\n");
        assert.ok(
          lines.findIndex((line) => line.startsWith("Take: ")) <
            lines.indexOf("Branch: winch/1-add-a-greeting"),
        );
      }
    });
  }
});

describe("a take left in this clone goes to origin before the working tree moves (#38, round 2)", () => {
  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: pushed even when the working tree then cannot go onto the item branch`, async () => {
      const w = world();
      git(
        w.r.work,
        "config",
        "remote.origin.pushurl",
        join(w.r.work, "no-such-remote.git"),
      );
      const extra = args[0] === "run" ? { steps: {} } : {};
      assert.equal((await winchIn(w, args, extra)).code, 1);
      const take = git(w.r.work, "rev-parse", BRANCH);
      git(w.r.work, "config", "--unset", "remote.origin.pushurl");
      git(w.r.work, "switch", "--quiet", "--detach", "origin/main");
      writeFileSync(join(w.r.work, "left-here.txt"), "a change of a person\n");

      const next = await winchIn(w, args, extra);
      assert.equal(next.code, 1);
      assert.match(
        next.stdout,
        new RegExp(
          `^Take: item 1, taken in this clone only until now, pushed at ${take}$`,
          "m",
        ),
      );
      assert.match(
        next.stderr,
        /the working tree has changes that winch would carry onto /,
      );
      assert.equal(git(w.r.origin, "rev-parse", BRANCH), take);
    });
  }
});

describe("the take stops for a missing field (#38)", () => {
  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: one question event naming the field, needs-human, ready removed, and nothing made`, async () => {
      const w = world(NO_CRITERIA);
      const before = gitState(w.r);
      const result = await winchIn(w, args);
      assert.equal(result.code, 1);
      assert.equal(
        result.stderr,
        `${prefix}: item 1 is not taken: Done when: the description has no part under a heading "### Done when"\n`,
      );
      assertNothingMade(w.r, before);
      const [event, ...more] = bodies(w);
      assert.deepEqual(more, []);
      assert.match(event ?? "", /^### Question\\: Add a greeting$/m);
      assert.match(event ?? "", /^- \*\*Stopped at:\*\* take$/m);
      assert.match(event ?? "", /^- \*\*Missing:\*\* Done when$/m);
      assert.deepEqual(await signals(w), ["run", "needs-human"]);
      assert.equal(existsSync(result.agent.recordPath), false);
    });
  }

  it("names every field the setup requires that the description lacks or leaves empty", async () => {
    const w = world(
      "### Context\n\n_No response_\n\n### Done when\n\n- [ ]\n",
      `${SETUP}tracker:\n  required-fields: [What, context]\n`,
    );
    const result = await winchIn(w, ["run", "1"]);
    assert.equal(result.code, 1);
    assert.match(
      bodies(w)[0] ?? "",
      /^- \*\*Missing:\*\* What, context, Done when$/m,
    );
    assert.match(
      result.stderr,
      /^winch run: item 1 is not taken: What: the description has no part under a heading "### What"; context: the part under "### context" is empty; Done when: the part under "### Done when" holds no criterion\n$/,
    );
  });

  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: the take of the item once the field is there clears needs-human once ready is set again`, async () => {
      const w = world(NO_CRITERIA);
      assert.equal((await winchIn(w, args)).code, 1);
      assert.ok((await signals(w)).includes("needs-human"));
      w.tracker.editDescription(
        "1",
        `${NO_CRITERIA}\n\n### Done when\n\n- \`hello\` prints a greeting.`,
      );
      // The refusal removed ready; the person sets it again, after the edit.
      await w.tracker.setSignal("1", "ready");
      // No steps: the run ends after the take. Under winch run its own clearing after the action
      // clears needs-human too, so only the winch step variant tells the take's clearing apart.
      const result = await winchIn(
        w,
        args,
        args[0] === "run" ? { steps: {} } : {},
      );
      assert.match(
        result.stdout,
        /^Take: item 1, 1 criterion and 0 resources /m,
      );
      assert.deepEqual(await signals(w), ["ready", "run"]);
      assert.equal(
        bodies(w).filter((body) => body.startsWith("### Question")).length,
        1,
      );
    });
  }

  for (const [prefix, args] of COMMANDS) {
    it(`${prefix}: a "Done when" that holds only an HTML comment is a field without a criterion`, async () => {
      // What a Markdown issue template leaves when nobody fills the part.
      const w = world(
        "### What\n\nSay hello.\n\n### Done when\n\n<!-- list the criteria -->\n",
      );
      const before = gitState(w.r);
      const result = await winchIn(w, args);
      assert.equal(result.code, 1);
      assert.equal(
        result.stderr,
        `${prefix}: item 1 is not taken: Done when: the part under "### Done when" holds no criterion\n`,
      );
      assertNothingMade(w.r, before);
      assert.match(bodies(w)[0] ?? "", /^- \*\*Missing:\*\* Done when$/m);
      assert.ok((await signals(w)).includes("needs-human"));
    });
  }

  it("reads the criteria from the field the setup names, whatever the form calls it", async () => {
    const description =
      "### What\n\nSay hello.\n\n### Acceptance Criteria\n\n- `hello` prints a greeting.";
    const named = world(
      description,
      `${SETUP}tracker:\n  criteria-field: acceptance criteria\n`,
    );
    const taken = await winchIn(named, ["run", "1"], { steps: {} });
    assert.match(taken.stdout, /^Take: item 1, 1 criterion /m);
    assert.match(
      onOrigin(named.r, `${ITEM_DIR}/requirements.md`),
      /^- C1: `hello` prints a greeting\.$/m,
    );

    // The same description under the default: it has no "Done when".
    const unnamed = world(description);
    const refused = await winchIn(unnamed, ["run", "1"], { steps: {} });
    assert.equal(refused.code, 1);
    assert.match(bodies(unnamed)[0] ?? "", /^- \*\*Missing:\*\* Done when$/m);
  });
});

/** A description with every kind of criterion line and link the take reads. */
const RICH = [
  "Say hello, as [the guide](docs/greeting.md) and <https://example.com/hello> say; see #12.",
  "",
  "### Done when",
  "",
  "1. `hello` prints a greeting.",
  "- [x] `hello --name Ann`",
  "  greets Ann.",
  "",
  "* `hello --help` lists `--name`.",
  "",
  "### Notes",
  "",
  "![logo](docs/logo.png) and https://example.com/hello again, `src/hello.ts`, `no/such/file.ts`.",
].join("\n");

const RICH_REQUIREMENTS = `# Add a greeting

- Item: 1
- Description revision: 1@1

## Criteria

- C1: \`hello\` prints a greeting.
- C2: \`hello --name Ann\` greets Ann.
- C3: \`hello --help\` lists \`--name\`.

## Resources

- R1: docs/greeting.md (read 2026-12-01)
- R2: https://example.com/hello (read 2026-12-01)
- R3: docs/logo.png (read 2026-12-01)
- R4: src/hello.ts (read 2026-12-01)

## Description

${RICH.split("\n")
  .map((line) => (line === "" ? ">" : `> ${line}`))
  .join("\n")}
`;

describe("the take refuses a description edited after ready (#163)", () => {
  // `trackerWith` sets ready at 10:00:00.000Z.
  const EDITED = `${DESCRIPTION}\n\nMore.`;
  const TAKEN = /^Take: item 1, \d+ criteri(?:on|a) and 0 resources /m;
  const asked = (w: World) =>
    bodies(w).filter((body) => body.startsWith("### Question"));

  function takeOf(args: readonly string[]) {
    return args[0] === "run" ? { steps: {} } : {};
  }

  function assertAskedAgain(w: World, result: { code: number }) {
    assert.equal(result.code, 1);
    const [event, ...more] = bodies(w);
    assert.deepEqual(more, []);
    assert.match(event ?? "", /^### Question\\: Add a greeting$/m);
    assert.match(event ?? "", /^- \*\*Stopped at:\*\* take$/m);
    assert.match(event ?? "", /ready/);
    assert.match(event ?? "", /set again/);
  }

  for (const [prefix, args] of COMMANDS) {
    for (const [name, at] of [
      ["after the second ready was set", "2026-12-01T10:00:05.000Z"],
      ["in the same second as ready", "2026-12-01T10:00:00.500Z"],
    ] as const) {
      it(`${prefix}: an edit ${name} is one question, needs-human, ready removed, and nothing made`, async () => {
        const w = world();
        w.tracker.editDescription("1", EDITED, at);
        const before = gitState(w.r);
        const result = await winchIn(w, args);
        assertAskedAgain(w, result);
        assertNothingMade(w.r, before);
        assert.deepEqual(await signals(w), ["run", "needs-human"]);
        assert.equal(existsSync(result.agent.recordPath), false);
      });
    }

    it(`${prefix}: an item whose tracker gives no time for ready is refused the same way`, async () => {
      const w = world();
      w.tracker.signalSetAt = async () => null;
      const before = gitState(w.r);
      const result = await winchIn(w, args);
      assertAskedAgain(w, result);
      assertNothingMade(w.r, before);
      assert.deepEqual(await signals(w), ["run", "needs-human"]);
    });

    it(`${prefix}: an edit before ready is taken`, async () => {
      const w = world();
      w.tracker.editDescription("1", EDITED, "2026-12-01T09:59:59.000Z");
      const result = await winchIn(w, args, takeOf(args));
      assert.match(result.stdout, TAKEN);
      assert.deepEqual(asked(w), []);
      assert.ok((await signals(w)).includes("ready"));
    });

    it(`${prefix}: a description never edited is taken`, async () => {
      const w = world();
      const result = await winchIn(w, args, takeOf(args));
      assert.match(result.stdout, TAKEN);
      assert.deepEqual(asked(w), []);
    });

    it(`${prefix}: a time that cannot be read is the tracker's error, and nothing is made`, async () => {
      for (const read of ["signalSetAt", "descriptionEditedAt"] as const) {
        const w = world();
        w.tracker[read] = async () => {
          throw new Error(`${read} unavailable`);
        };
        const before = gitState(w.r);
        const result = await winchIn(w, args);
        assert.equal(result.code, 1);
        assert.match(result.stderr, new RegExp(`${read} unavailable`));
        assertNothingMade(w.r, before);
        assert.deepEqual(bodies(w), []);
        assert.deepEqual(await signals(w), ["ready", "run"]);
      }
    });

    it(`${prefix}: when ready cannot be removed the refusal and needs-human stay, and nothing is made`, async () => {
      const w = world();
      w.tracker.editDescription("1", EDITED, "2026-12-01T10:00:05.000Z");
      w.tracker.clearSignal = async () => {
        throw new Error("clear unavailable");
      };
      const before = gitState(w.r);
      const result = await winchIn(w, args);
      assertAskedAgain(w, result);
      assert.match(result.stderr, /ready was not removed/);
      assertNothingMade(w.r, before);
      assert.deepEqual(await signals(w), ["ready", "run", "needs-human"]);
    });

    it(`${prefix}: a missing field reads no time, says ready has to be set again, and removes it`, async () => {
      const w = world(NO_CRITERIA);
      const unread = async () => {
        throw new Error("a time was read");
      };
      w.tracker.signalSetAt = unread;
      w.tracker.descriptionEditedAt = unread;
      const result = await winchIn(w, args);
      assert.equal(result.code, 1);
      assert.match(bodies(w)[0] ?? "", /set again/);
      assert.deepEqual(await signals(w), ["run", "needs-human"]);
    });

    it(`${prefix}: when ready cannot be removed after a missing field, the refusal and needs-human stay`, async () => {
      const w = world(NO_CRITERIA);
      w.tracker.clearSignal = async () => {
        throw new Error("clear unavailable");
      };
      const before = gitState(w.r);
      const result = await winchIn(w, args);
      assert.equal(result.code, 1);
      assertNothingMade(w.r, before);
      assert.equal(bodies(w).length, 1);
      assert.deepEqual(await signals(w), ["ready", "run", "needs-human"]);
    });

    it(`${prefix}: ready set again after the refusal takes the item`, async () => {
      const w = world();
      w.tracker.editDescription("1", EDITED, "2026-12-01T10:00:05.000Z");
      assert.equal((await winchIn(w, args)).code, 1);
      await w.tracker.setSignal("1", "ready");
      const result = await winchIn(w, args, takeOf(args));
      assert.match(result.stdout, TAKEN);
    });
  }
});

describe("requirements.md, written once at the take (#38)", () => {
  it("holds C1…Cn in the order of Done when and each link once with the date of the take", async () => {
    const w = world(RICH);
    seedMain(w.r, { "src/hello.ts": "export {};\n" });
    const result = await winchIn(w, ["run", "1"], { steps: {} });
    assert.match(
      result.stdout,
      /^Take: item 1, 3 criteria and 4 resources in \.winch\/items\/1-add-a-greeting\/requirements\.md, committed and pushed at [0-9a-f]{40}$/m,
    );
    assert.equal(
      `${onOrigin(w.r, `${ITEM_DIR}/requirements.md`)}\n`,
      RICH_REQUIREMENTS,
    );
    // The take's commit holds requirements.md and the record, and nothing else.
    assert.equal(
      git(w.r.origin, "log", "-1", "--format=%s", BRANCH),
      "Take item 1",
    );
    assert.deepEqual(
      git(w.r.origin, "diff", "--name-only", "main", BRANCH).split("\n"),
      [`${ITEM_DIR}/execution-record.json`, `${ITEM_DIR}/requirements.md`],
    );
  });

  it("counts a path in backticks only as a regular file or a directory of the repository", async () => {
    const w = world(
      "### Done when\n\n- `hello` works.\n\n### Notes\n\n`src/hello.ts`, `src/`, `docs/latest`, `docs/missing.md`.",
    );
    seedMain(
      w.r,
      { "src/hello.ts": "export {};\n", "docs/real.md": "real\n" },
      { "docs/latest": "real.md" },
    );
    const result = await winchIn(w, ["run", "1"], { steps: {} });
    assert.match(result.stdout, /^Take: item 1, 1 criterion and 2 resources /m);
    const text = onOrigin(w.r, `${ITEM_DIR}/requirements.md`);
    assert.match(text, /^- R1: src\/hello\.ts \(read 2026-12-01\)$/m);
    assert.match(text, /^- R2: src \(read 2026-12-01\)$/m);
    assert.doesNotMatch(text, /^- R3/m);
  });

  it("is not written again by plan when the item changed after the take", async () => {
    const w = world();
    assert.equal((await winchIn(w, ["run", "1"], { steps: {} })).code, 1);
    const taken = onOrigin(w.r, `${ITEM_DIR}/requirements.md`);
    w.tracker.editTitle("1", "Say hello instead");
    w.tracker.editDescription("1", "### Done when\n\n- Something else.");
    // An agent of an earlier attempt left its own version in the working tree.
    writeFile(join(w.r.work, ITEM_DIR, "requirements.md"), "# Mine\n");
    const result = await winchIn(w, ["step", "plan", "1"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(onOrigin(w.r, `${ITEM_DIR}/requirements.md`), taken);
    assert.equal(result.agent.record().requirements, `${taken}\n`);
    assert.doesNotMatch(result.stdout, /^Take:/m);
  });

  it("hands the step the committed file, not what is in the working tree", async () => {
    const w = world();
    assert.equal((await winchIn(w, ["run", "1"], { steps: {} })).code, 1);
    const path = join(w.r.work, ITEM_DIR, "requirements.md");
    const taken = readFileSync(path, "utf8");
    rmSync(path);
    const result = await winchIn(w, ["step", "plan", "1"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.agent.record().requirements, taken);
  });

  it("is taken once: a run that finds it committed goes on to plan, also from another clone", async () => {
    const w = world();
    const one = await winchIn(w, ["run", "1"], { steps: {} });
    assert.match(one.stdout, /^Run: take for item 1$/m);
    assert.match(
      one.stderr,
      /^winch run: the run of item 1 reached plan, and this winch does not have the step plan yet$/m,
    );
    const other = mkdtempSync(join(w.r.root, "other-"));
    git(w.r.root, "clone", "--quiet", w.r.origin, other);
    for (const cwd of [w.r.work, other]) {
      const again = await winch(["run", "1"], {
        cwd,
        env: envWith(standInAgent(scratch, { artifact: "none" }).bin),
        tracker: () => w.tracker,
        host: () => w.host,
        steps: {},
      });
      assert.equal(again.code, 1, again.stderr);
      assert.match(again.stderr, /reached plan, and this winch does not have/);
      // Nothing ran: the run found itself at plan, which this winch has not.
      assert.equal(again.stdout, "");
    }
    assert.equal(
      git(w.r.origin, "log", "--format=%s", `main..${BRANCH}`),
      "Take item 1",
    );
  });
});

describe("an item opened again after winch close (#70)", () => {
  /** Item 1 merged, closed by `winch close` and opened again by a person. */
  async function reopened(left: "nowhere" | "on origin" | "in this clone") {
    const w = world();
    seedBranch(w.r, {
      [`${ITEM_DIR}/requirements.md`]: takenRequirements("an earlier take"),
      [`${ITEM_DIR}/plan.md`]: "# An earlier plan\n",
      [`${ITEM_DIR}/execution-record.json`]: serializeRecord({
        ...emptyRecord("1"),
        pullRequest: {
          id: "1",
          url: "https://host.example/acme/widgets/pull/1",
          metricsComment: null,
          openedEvent: null,
          reviewComments: [],
        },
      }),
    });
    w.host.addPull({ branch: BRANCH });
    w.host.merge("1", "a".repeat(40));
    mergeIntoMain(w.r, "--squash");
    if (left === "in this clone") {
      git(w.r.work, "fetch", "--quiet", "origin");
      git(
        w.r.work,
        "branch",
        "--quiet",
        "--no-track",
        BRANCH,
        `origin/${BRANCH}`,
      );
    }
    if (left !== "on origin")
      git(w.r.origin, "branch", "--quiet", "-D", BRANCH);
    assert.equal((await winchIn(w, ["close", "1"])).code, 0);
    w.tracker.reopen("1");
    return w;
  }

  const REFUSED =
    "item 1 is not taken: the merge of https://host.example/acme/widgets/pull/1 closed it (refs/winch/closed/1 on origin), and it is open again; winch asks on the item what is to be done, and goes on with nothing of the earlier run";

  for (const [prefix, args] of COMMANDS) {
    for (const left of ["nowhere", "on origin", "in this clone"] as const) {
      it(`${prefix}: refuses with a question to a person when the item branch is left ${left}`, async () => {
        const w = await reopened(left);
        const before = gitState(w.r);
        const result = await winchIn(w, args);
        assert.equal(result.code, 1);
        assert.equal(result.stderr, `${prefix}: ${REFUSED}\n`);
        // No push brings the branch back, and the working tree stays where it was.
        assert.deepEqual({ ...gitState(w.r), work: before.work }, before);
        assert.equal(existsSync(result.agent.recordPath), false);
        const [event, ...more] = bodies(w);
        assert.deepEqual(more, []);
        assert.match(event ?? "", /^### Question\\: Add a greeting$/m);
        assert.match(
          event ?? "",
          /git push origin --delete refs\/winch\/closed\/1$/m,
        );
        assert.ok((await signals(w)).includes("needs-human"));
      });
    }

    it(`${prefix}: asks for ready first where the item is not taken, and leaves the item alone then`, async () => {
      const w = await reopened("nowhere");
      await w.tracker.clearSignal("1", "ready");
      const result = await winchIn(w, args);
      assert.equal(result.code, 1);
      assert.equal(result.stderr, `${prefix}: ${READY_REFUSAL}\n`);
      assert.deepEqual(bodies(w), []);
      assert.deepEqual(await signals(w), ["run"]);
    });

    it(`${prefix}: an origin that does not answer for the mark is an error, with nothing on the item`, async () => {
      for (const left of ["nowhere", "on origin"] as const) {
        for (const asked of ["ls-remote", "fetch"]) {
          const w = await reopened(left);
          const result = await winchIn(w, args, {}, (bin) => {
            // git as it is, but for the one question about the mark.
            const real = join(git(w.r.work, "--exec-path"), "git");
            writeFileSync(
              join(bin, "git"),
              `#!/bin/sh\ncase "$*" in\n*${asked}*${markRef("1")}*) echo "no answer" >&2; exit 128;;\nesac\nexec "${real}" "$@"\n`,
            );
            chmodSync(join(bin, "git"), 0o755);
          });
          assert.equal(result.code, 1);
          assert.match(result.stderr, /: cannot (ask|fetch) .*no answer/);
          assert.deepEqual(bodies(w), []);
          assert.deepEqual(await signals(w), ["ready", "run"]);
        }
      }
    });
  }

  it("refuses also on a mark it cannot read", async () => {
    const w = await reopened("on origin");
    git(w.r.origin, "update-ref", markRef("1"), "refs/heads/main");
    const result = await winchIn(w, ["run", "1"]);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /origin holds refs\/winch\/closed\/1, .* winch cannot read what it says/,
    );
    assert.equal(bodies(w).length, 1);
  });

  it("takes the item anew once the branch, the folder and the mark are gone, as the question says", async () => {
    const w = await reopened("nowhere");
    assert.equal((await winchIn(w, ["run", "1"], { steps: {} })).code, 1);
    const dir = mkdtempSync(join(w.r.root, "remove-"));
    git(w.r.root, "clone", "--quiet", w.r.origin, dir);
    git(dir, "rm", "--quiet", "-r", ITEM_DIR);
    git(dir, "commit", "--quiet", "-m", "Remove the earlier folder of item 1");
    git(dir, "push", "--quiet", "origin", "HEAD:main");
    git(dir, "push", "--quiet", "origin", "--delete", markRef("1"));
    const anew = await winchIn(w, ["run", "1"], { steps: {} });
    assert.match(anew.stdout, /^Take: item 1, 1 criterion /m);
    assert.match(anew.stderr, /reached plan, /);
    assert.equal((await signals(w)).includes("needs-human"), false);
  });
});

/** Commits files on main on origin, as the repository holds them before the item. */
/** Merges origin's item branch into main on origin, as its pull request would, and leaves the branch. */
function mergeIntoMain(r: Repos, how: "--no-ff" | "--squash"): void {
  const dir = mkdtempSync(join(r.root, "merge-"));
  git(r.root, "clone", "--quiet", r.origin, dir);
  if (how === "--no-ff") {
    git(
      dir,
      "merge",
      "--quiet",
      "--no-ff",
      "-m",
      "Merge the item",
      `origin/${BRANCH}`,
    );
  } else {
    git(dir, "merge", "--quiet", "--squash", `origin/${BRANCH}`);
    git(dir, "commit", "--quiet", "-m", "The item, squashed");
  }
  git(dir, "push", "--quiet", "origin", "HEAD:main");
}

function seedMain(
  r: Repos,
  files: Record<string, string>,
  links: Record<string, string> = {},
): void {
  const dir = mkdtempSync(join(r.root, "main-"));
  git(r.root, "clone", "--quiet", r.origin, dir);
  for (const [path, text] of Object.entries(files)) {
    writeFile(join(dir, path), text);
  }
  for (const [path, target] of Object.entries(links)) {
    symlinkSync(target, join(dir, path));
  }
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "-m", "Seed main");
  git(dir, "push", "--quiet", "origin", "HEAD:main");
}

// GitHub, played from recorded answers in the format of test/fixtures/github/.

const ANSWERS = JSON.parse(
  readFileSync(join(root, "test/fixtures/github/take.json"), "utf8"),
) as Record<string, unknown>;

function answer(name: string, status = 200) {
  const body = ANSWERS[name];
  assert.ok(body !== undefined, `no answer ${name}`);
  return { status, body };
}

const ISSUE = "/repos/acme/tracker/issues/6";

function onGitHub(exchanges: RecordedExchange[]) {
  const r = makeRepos({ [SETUP_PATH]: SETUP });
  repos.push(r);
  githubOrigin(r);
  const recorded = new RecordedFetch(exchanges, {
    apiUrl: "https://api.github.com",
    token: "test-token-not-for-the-agent",
  });
  return { r, recorded };
}

describe("the take on recorded GitHub answers (#38)", () => {
  for (const [prefix, args] of [
    ["winch run", ["run", "#6"]],
    ["winch step", ["step", "plan", "#6"]],
  ] as const) {
    it(`${prefix}: an issue without winch:ready is read and nothing else is sent`, async () => {
      const { r, recorded } = onGitHub([
        {
          request: { method: "GET", path: ISSUE },
          response: answer("issue-not-ready"),
        },
      ]);
      const before = gitState(r);
      const agent = standInAgent(scratch, { artifact: "write" });
      const result = await winch([...args], {
        cwd: r.work,
        env: envWith(agent.bin, { GITHUB_REPOSITORY: "acme/tracker" }),
        fetch: recorded.fetch,
      });
      assert.equal(result.code, 1);
      assert.equal(
        result.stderr,
        `${prefix}: ${READY_REFUSAL.replace("item 1", "item 6")}\n`,
      );
      recorded.assertDone();
      assertNothingMade(r, before);
      assert.equal(existsSync(agent.recordPath), false);
    });

    it(`${prefix}: an issue without "Done when" gets one question comment and winch:needs-human`, async () => {
      const readItem: RecordedExchange = {
        request: { method: "GET", path: ISSUE },
        response: answer("issue-no-done-when"),
      };
      const { r, recorded } = onGitHub([
        readItem,
        readItem,
        {
          request: {
            method: "POST",
            path: `${ISSUE}/comments`,
            check: (body) => {
              const text = String((body as { body?: unknown }).body);
              assert.match(text, /^### Question\\: Run one step$/m);
              assert.match(text, /^- \*\*Missing:\*\* Done when$/m);
            },
          },
          response: answer("question-comment", 201),
        },
        readItem,
        {
          request: {
            method: "POST",
            path: `${ISSUE}/labels`,
            body: { labels: ["winch:needs-human"] },
          },
          response: answer("labels-after"),
        },
        readItem,
        {
          request: {
            method: "DELETE",
            path: `${ISSUE}/labels/winch%3Aready`,
          },
          response: answer("labels-without-ready"),
        },
      ]);
      const before = gitState(r);
      const agent = standInAgent(scratch, { artifact: "write" });
      const result = await winch([...args], {
        cwd: r.work,
        env: envWith(agent.bin, { GITHUB_REPOSITORY: "acme/tracker" }),
        fetch: recorded.fetch,
      });
      assert.equal(result.code, 1);
      assert.equal(
        result.stderr,
        `${prefix}: item 6 is not taken: Done when: the description has no part under a heading "### Done when"\n`,
      );
      recorded.assertDone();
      // The last request removes winch:ready (it reads no time: the missing field is refused
      // first), and none touched git: no branch, commit or push.
      assertNothingMade(r, before);
      assert.equal(existsSync(agent.recordPath), false);
    });
  }
});
