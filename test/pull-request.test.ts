import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { renderMarkdown } from "../src/content/markdown.ts";
import { pullRequestMarkdown } from "../src/host/github.ts";
import {
  type BodyInput,
  changedPaths,
  pullRequestContent,
  steersChecks,
} from "../src/pull-request.ts";
import type { ItemSession } from "../src/step.ts";
import { git, gitEnv, makeRepos, writeFile } from "./helpers/git-repo.ts";

describe("the files that decide what the checks do (#44)", () => {
  const CHECKS = ["npm test", "sh ./scripts/check.sh && make lint"];

  for (const [path, why] of [
    ["package.json", /scripts and dependencies/],
    ["packages/web/package.json", /scripts and dependencies/],
    ["scripts/check.sh", /a command of the setup's checks names it/],
    ["test/greeting.test.ts", /^a test$/],
    ["src/__tests__/greeting.ts", /^a test$/],
    ["src/greeting.spec.js", /^a test$/],
    ["pkg/greeting_test.go", /^a test$/],
    ["tests/test_greeting.py", /^a test$/],
    ["conftest.py", /^a test$/],
    ["biome.json", /test or lint configuration/],
    ["tsconfig.build.json", /test or lint configuration/],
    ["eslint.config.mjs", /test or lint configuration/],
    [".eslintrc.cjs", /test or lint configuration/],
    ["vitest.config.ts", /test or lint configuration/],
    ["pyproject.toml", /test or lint configuration/],
    ["Makefile", /test or lint configuration/],
    ["test/tsconfig.json", /test or lint configuration/],
    ["tests/jest.config.json", /test or lint configuration/],
    ["types/greeting.test.d.ts", /^a test$/],
    ["package-lock.json", /which versions of the tools/],
    ["web/yarn.lock", /which versions of the tools/],
    ["pnpm-lock.yaml", /which versions of the tools/],
    ["jest.config.json", /test or lint configuration/],
    ["babel.config.js", /test or lint configuration/],
    [".babelrc", /test or lint configuration/],
  ] as const) {
    it(`recognises ${path}`, () => {
      assert.match(steersChecks(path, CHECKS) ?? "", why);
    });
  }

  for (const path of [
    "src/greeting.ts",
    "README.md",
    "scripts/check.sh.bak",
    "docs/testing.md",
    "src/contest.ts",
  ]) {
    it(`does not take ${path} for one`, () => {
      assert.equal(steersChecks(path, CHECKS), null);
    });
  }
});

function input(lines: number, checks = ""): BodyInput {
  return {
    item: {
      ref: "1",
      title: "Add a greeting",
      description: "",
      descriptionRevision: "1",
      closed: false,
      signals: [],
    },
    branch: "winch/1-add-a-greeting",
    base: "main",
    itemDir: ".winch/items/1-add-a-greeting",
    plan: "# Plan\n\n## End state\n\nThe greeting is there.\n\n## Phase 1 — Greet\n\nIntent: greet.\n",
    phases: [
      {
        phase: 1,
        title: "Greet",
        commit: "a".repeat(40),
        fixAttempts: 1,
        path: ".winch/items/1-add-a-greeting/phases/1.md",
        text: `# Phase 1\n\n## Conditions\n\n${Array.from({ length: lines }, (_, n) => `- condition ${n}`).join("\n")}\n\n## Stop\n\nnone\n\n## Checks by winch\n\n| Command | Result | Time |\n${checks}`,
      },
    ],
    changed: [{ change: "changed", path: "package.json" }],
    checks: ["npm test"],
    human: [],
    product: [],
  };
}

/** A plan whose `## End state` is `lines` lines long, each `- state line <n>`. */
function planWithEndState(lines: number): string {
  const entries = Array.from({ length: lines }, (_, n) => `- state line ${n}`);
  return `# Plan\n\n## End state\n\n${entries.join("\n")}\n\n## Phase 1 — Greet\n\nIntent: greet.\n`;
}

describe("the body of the pull request (#44)", () => {
  it("is built whole when it fits, with the table of Phases and nothing cut", () => {
    const body = renderMarkdown(pullRequestContent(input(3)));
    assert.match(
      body,
      /^\| 1\\: Greet \| a{40} \| 1 \| \.winch\/items\/1-add-a-greeting\/phases\/1\.md \|$/m,
    );
    assert.doesNotMatch(body, /condition 2/);
    assert.doesNotMatch(body, /Cut here/);
  });

  it("halves the longest text from the end until it fits, keeping winch's own lines", () => {
    const limit = 2500;
    const long = input(0);
    long.plan = planWithEndState(500);
    const content = pullRequestContent(
      long,
      (body) => Buffer.byteLength(renderMarkdown(body)) <= limit,
    );
    const body = renderMarkdown(content);
    assert.ok(Buffer.byteLength(body) <= limit);
    assert.match(body, /^\| 1\\: Greet \| a{40} \| 1 \|/m);
    assert.match(body, /^- state line 0$/m);
    assert.doesNotMatch(body, /state line 499/);
    assert.match(
      body,
      /^- Cut here to fit the host's limit for a body; the whole text is in \.winch\/items\/1-add-a-greeting\/plan\.md on winch\/1-add-a-greeting\.$/m,
    );
    assert.match(body, /^- package\.json \(changed\)/m);
  });

  it("carries no line of the phase files' checks or conditions, cut or not", () => {
    const two = input(0);
    const [first] = two.phases;
    assert.ok(first !== undefined);
    const markers = [1, 2].flatMap((n) => [
      `MARKER-CONDITION-${n}`,
      `MARKER-CHECK-${n}`,
    ]);
    two.phases = [1, 2].map((n) => ({
      ...first,
      phase: n,
      path: `.winch/items/1-add-a-greeting/phases/${n}.md`,
      text: `# P\n\n## Conditions\n\n- MARKER-CONDITION-${n}\n\n## Checks by winch\n\n- MARKER-CHECK-${n}\n`,
    }));
    two.plan = planWithEndState(200);
    const cutNotice =
      /^- Cut here to fit the host's limit for a body; the whole text is in \.winch\/items\/1-add-a-greeting\/plan\.md on winch\/1-add-a-greeting\.$/m;
    const whole = renderMarkdown(pullRequestContent(two));
    const limit = Buffer.byteLength(whole) - 1000;
    for (const [fits, cut] of [
      [() => true, false],
      [
        (content: ReturnType<typeof pullRequestContent>) =>
          Buffer.byteLength(renderMarkdown(content)) <= limit,
        true,
      ],
    ] as const) {
      const content = pullRequestContent(two, fits);
      const body = renderMarkdown(content);
      assert.doesNotMatch(body, /MARKER/);
      assert.doesNotMatch(JSON.stringify(content), /MARKER/);
      for (const marker of markers) {
        assert.ok(!body.includes(marker), marker);
        assert.ok(!JSON.stringify(content).includes(marker), marker);
      }
      if (cut) assert.match(body, cutNotice);
      else assert.doesNotMatch(body, cutNotice);
    }
  });

  it("halves a single long line too", () => {
    const one = input(0);
    one.plan = `## End state\n\n${"x".repeat(20000)}\n`;
    const body = renderMarkdown(
      pullRequestContent(
        one,
        (content) => Buffer.byteLength(renderMarkdown(content)) <= 4000,
      ),
    );
    assert.ok(Buffer.byteLength(body) <= 4000);
    assert.match(body, /^- x+ …$/m);
  });

  describe("what the cut takes first", () => {
    /**
     * A branch that changes 300 tests and a package.json, a plan with 100 lines of End state and
     * a condition a person checks.
     */
    function large(): BodyInput {
      const big = input(0);
      big.plan = planWithEndState(100);
      big.changed = [
        ...Array.from({ length: 300 }, (_, n) => ({
          change: "changed",
          path: `test/case-${n}.test.ts`,
        })),
        { change: "changed", path: "package.json" },
      ];
      big.human = ["phase 1: the greeting reads well"];
      return big;
    }

    function cutTo(limit: number): string {
      const body = renderMarkdown(
        pullRequestContent(
          large(),
          (content) => Buffer.byteLength(renderMarkdown(content)) <= limit,
        ),
      );
      assert.ok(Buffer.byteLength(body) <= limit);
      return body;
    }

    function kept(body: string): void {
      assert.match(
        body,
        /^- Phase 1\\: the greeting reads well \(check\\: human/m,
      );
      assert.match(body, /^- package\.json \(changed\)/m);
      assert.match(body, /^\| 1\\: Greet \| a{40} \| 1 \|/m);
      assert.match(body, /^- winch ran the setup's checks after each phase/m);
    }

    it("cuts End state before the list of changed files", () => {
      const whole = Buffer.byteLength(
        renderMarkdown(pullRequestContent(large())),
      );
      const body = cutTo(whole - 300);
      kept(body);
      assert.match(body, /^- state line 0$/m);
      assert.doesNotMatch(body, /state line 99$/m);
      assert.match(body, /^- test\/case-299\.test\.ts \(changed\)/m);
      assert.match(
        body,
        /^- Cut here to fit the host's limit for a body; the whole text is in \.winch\/items\/1-add-a-greeting\/plan\.md on winch\/1-add-a-greeting\.$/m,
      );
    });

    it("then cuts the changed tests, and keeps package.json and the condition for a person", () => {
      const body = cutTo(3000);
      kept(body);
      assert.doesNotMatch(body, /state line \d/);
      assert.doesNotMatch(body, /case-299/);
      assert.match(
        body,
        /^- Cut here to fit the host's limit for a body; the whole text is in the output of git diff --name-status --no-renames main\.\.\.winch\/1-add-a-greeting\.$/m,
      );
    });
    it("keeps the condition for a person and winch's own lines when everything that may be cut is cut, the list of changed files included", () => {
      // The smallest limit the body can be cut to: below it, nothing is left to cut.
      let lo = 0;
      let hi = Buffer.byteLength(renderMarkdown(pullRequestContent(large())));
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        try {
          cutTo(mid);
          hi = mid;
        } catch {
          lo = mid + 1;
        }
      }
      const body = cutTo(lo);
      assert.match(
        body,
        /^- Phase 1\\: the greeting reads well \(check\\: human/m,
      );
      assert.match(body, /^\| 1\\: Greet \| a{40} \| 1 \|/m);
      assert.doesNotMatch(body, /state line \d|case-\d|package\.json/);
      assert.match(
        body,
        /^- Cut here to fit the host's limit for a body; the whole text is in the output of git diff --name-status --no-renames main\.\.\.winch\/1-add-a-greeting\.$/m,
      );
    });
  });

  it("reaches GitHub with winch's own branch, the File column and the cut line as they are when the item's slug holds a keyword and a digit", () => {
    const fix = input(0);
    fix.plan = planWithEndState(400);
    fix.branch = "winch/7-fix-2-bugs";
    fix.itemDir = ".winch/items/7-fix-2-bugs";
    const [phase] = fix.phases;
    if (phase !== undefined) {
      fix.phases = [{ ...phase, path: `${fix.itemDir}/phases/1.md` }];
    }
    const content = pullRequestContent(
      fix,
      (body) => Buffer.byteLength(pullRequestMarkdown(body)) <= 3000,
    );
    const body = pullRequestMarkdown(content);
    assert.match(body, /^- \*\*Branch:\*\* winch\/7-fix-2-bugs$/m);
    assert.match(body, /\| \.winch\/items\/7-fix-2-bugs\/phases\/1\.md \|$/m);
    assert.match(
      body,
      /^- Cut here to fit the host's limit for a body; the whole text is in \.winch\/items\/7-fix-2-bugs\/plan\.md on winch\/7-fix-2-bugs\.$/m,
    );
    assert.doesNotMatch(body, /"fix"/);
  });

  it("drops a single line of at most 200 characters instead of halving it", () => {
    const one = input(0);
    one.plan = `## End state\n\n${"y".repeat(200)}\n`;
    const whole = renderMarkdown(pullRequestContent(one));
    const body = renderMarkdown(
      pullRequestContent(
        one,
        (content) =>
          Buffer.byteLength(renderMarkdown(content)) < Buffer.byteLength(whole),
      ),
    );
    assert.doesNotMatch(body, /y{10}/);
    assert.match(body, /^#### End state\n\n- Cut here to fit/m);
  });

  it("throws when nothing is left to cut and the body still does not fit", () => {
    assert.throws(
      () => pullRequestContent(input(3), () => false),
      /does not fit the host's limit even with all text from the item's files cut/,
    );
  });
});

describe("the order, the End state marker and the table of Phases (#18)", () => {
  const INTRO = [
    "winch ran the setup's checks after each phase and committed the phase only with every check green.",
    "See the listed files for the output of the checks and for how the agent shows each condition; winch does not check the agent's text.",
  ];
  const DIR = ".winch/items/1-add-a-greeting";
  const WHOLE = "# Phase\n\n## Conditions\n\n- c\n\n## Checks by winch\n\nx\n";

  function sectionsOf(one: BodyInput) {
    return pullRequestContent(one).sections;
  }

  function phases(one: BodyInput) {
    const section = sectionsOf(one).find((s) => s.heading === "Phases");
    assert.ok(section !== undefined, "no section Phases");
    return section;
  }

  it("keeps the order End state, To look at, Not checked, Phases", () => {
    assert.deepEqual(
      sectionsOf(input(1)).map((section) => section.heading),
      ["End state", "To look at", "Not checked", "Phases"],
    );
  });

  it("takes one leading marker off a line of End state and nothing else", () => {
    const one = input(0);
    one.plan =
      "## End state\n\n- with dash\n* with star\nplain\n  - indented\n-no space\n- - twice\n- word  \nplain  \n- \n* \n";
    const [endState] = sectionsOf(one);
    assert.deepEqual(endState?.lines, [
      "with dash",
      "with star",
      "plain",
      "  - indented",
      "-no space",
      "- twice",
      "word  ",
      "plain  ",
      "",
      "",
    ]);
  });

  it("opens Phases with the two lines and a table with a row for each phase", () => {
    const two = input(1);
    const [first] = two.phases;
    assert.ok(first !== undefined);
    two.phases = [
      first,
      {
        phase: 2,
        title: "Wave",
        commit: "b".repeat(40),
        fixAttempts: 0,
        path: `${DIR}/phases/2.md`,
        text: WHOLE,
      },
    ];
    const section = phases(two);
    assert.deepEqual(section.lines, INTRO);
    assert.deepEqual(section.table, {
      columns: ["Phase", "Commit", "Fix attempts", "File"],
      rows: [
        ["1: Greet", "a".repeat(40), "1", `${DIR}/phases/1.md`],
        ["2: Wave", "b".repeat(40), "0", `${DIR}/phases/2.md`],
      ],
    });
  });

  it("gives a phase without a title the number alone", () => {
    for (const title of [null, ""]) {
      const one = input(1);
      one.phases = one.phases.map((phase) => ({ ...phase, title }));
      assert.equal(phases(one).table?.rows[0]?.[0], "1");
    }
  });

  for (const [what, text, sentences] of [
    [
      "a file that is not on the branch",
      null,
      [`${DIR}/phases/1.md is not on winch/1-add-a-greeting.`],
    ],
    [
      "a file without Checks by winch",
      "# P\n\n## Conditions\n\n- c\n",
      [`${DIR}/phases/1.md has no "## Checks by winch".`],
    ],
    [
      "a file without Conditions",
      "# P\n\n## Checks by winch\n\nx\n",
      [`${DIR}/phases/1.md has no "## Conditions".`],
    ],
    [
      "a file without either",
      "# P\n",
      [
        `${DIR}/phases/1.md has no "## Checks by winch".`,
        `${DIR}/phases/1.md has no "## Conditions".`,
      ],
    ],
  ] as const) {
    it(`keeps the row of ${what} and says so above the table`, () => {
      const one = input(1);
      one.phases = one.phases.map((phase) => ({ ...phase, text }));
      const section = phases(one);
      assert.deepEqual(section.lines, [...INTRO, ...sentences]);
      assert.equal(section.table?.rows.length, 1);
      assert.equal(section.table?.rows[0]?.[3], `${DIR}/phases/1.md`);
    });
  }

  it("renders the whole body of an item of two phases as phases/3.md quotes it", () => {
    const two = input(1);
    two.plan =
      "# Plan\n\n## End state\n\n- The greeting is there.\n* It is polite.\n\n## Phase 1 — Greet\n\nIntent: greet.\n";
    const [first] = two.phases;
    assert.ok(first !== undefined);
    two.phases = [
      { ...first, text: WHOLE },
      {
        phase: 2,
        title: "Wave",
        commit: "b".repeat(40),
        fixAttempts: 0,
        path: `${DIR}/phases/2.md`,
        text: WHOLE,
      },
    ];
    two.human = ["phase 2: the wording suits the users"];
    assert.equal(
      renderMarkdown(pullRequestContent(two)),
      `${[
        "### Add a greeting",
        "- **Item:** 1\n- **Branch:** winch/1-add-a-greeting\n- **Base:** main\n- **Phases:** 2",
        "#### End state",
        "- The greeting is there.\n- It is polite.",
        "#### To look at",
        "- package.json (changed)\\: its scripts and dependencies decide what the npm commands run\n- Phase 2\\: the wording suits the users (check\\: human\\: a person checks it; winch does not record that a person did)",
        "#### Not checked",
        "- Nothing\\: the plan marks no condition check\\: agent-product, the only kind no step checks yet.",
        "#### Phases",
        `- ${INTRO[0]}\n- ${INTRO[1]}`,
        [
          "| Phase | Commit | Fix attempts | File |",
          "| --- | --- | --- | --- |",
          `| 1\\: Greet | ${"a".repeat(40)} | 1 | ${DIR}/phases/1.md |`,
          `| 2\\: Wave | ${"b".repeat(40)} | 0 | ${DIR}/phases/2.md |`,
        ].join("\n"),
      ].join("\n\n")}\n`,
    );
  });
});

describe("a submodule in the body and in changedPaths() (#186)", () => {
  const SUBMODULE =
    "a submodule: the diff shows which commit it names, not what that commit holds";

  it("stands first under To look at, with its words, also when its path looks like a test", () => {
    const one = input(1);
    one.changed = [
      { change: "changed", path: "package.json" },
      { change: "added", path: "test/vendor/lib", submodule: true },
      { change: "changed", path: "deps/other", submodule: true },
    ];
    const body = renderMarkdown(pullRequestContent(one));
    const at = (text: string) => body.indexOf(text);
    // The Markdown of the body escapes each colon.
    const words = SUBMODULE.replaceAll(":", "\\:");
    assert.ok(at(`- test/vendor/lib (added)\\: ${words}`) > -1, body);
    assert.ok(at(`- deps/other (changed)\\: ${words}`) > -1, body);
    assert.ok(
      at("test/vendor/lib (added)") < at("package.json (changed)"),
      "a submodule comes before the other files",
    );
    assert.ok(at("deps/other (changed)") < at("package.json (changed)"));
    assert.doesNotMatch(body, /test\/vendor\/lib \(added\)\\: a test/);
  });

  it("gives a hidden submodule, new, moved and removed, as one of changedPaths() on a real repository", () => {
    const r = makeRepos({ "keep.txt": "kept\n", "gone/x": "x\n" });
    try {
      const stage = (commits: Record<string, string>) => {
        writeFile(
          join(r.work, ".gitmodules"),
          Object.keys(commits)
            .map(
              (path) =>
                `[submodule "${path}"]\n\tpath = ${path}\n\turl = https://host.example/${path}\n\tignore = all\n`,
            )
            .join(""),
        );
        git(r.work, "add", ".gitmodules");
        for (const [path, commit] of Object.entries(commits)) {
          mkdirSync(join(r.work, path), { recursive: true });
          git(
            r.work,
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${commit},${path}`,
          );
        }
      };
      stage({ moved: "1".repeat(40), removed: "2".repeat(40) });
      git(r.work, "commit", "--quiet", "-m", "Two submodules");
      const base = git(r.work, "rev-parse", "HEAD");
      stage({ moved: "3".repeat(40), fresh: "4".repeat(40) });
      git(r.work, "rm", "--quiet", "--cached", "removed");
      writeFile(join(r.work, "plain.txt"), "plain\n");
      git(r.work, "add", "plain.txt");
      git(r.work, "commit", "--quiet", "-m", "Change them");
      const session = {
        repoDir: r.work,
        env: gitEnv,
        tip: git(r.work, "rev-parse", "HEAD"),
        itemDir: ".winch/items/1-x",
        branch: { branch: "winch/1-x" },
      } as unknown as ItemSession;
      assert.deepEqual(
        changedPaths(session, base).filter(
          (entry) => entry.path !== ".gitmodules",
        ),
        [
          { change: "added", path: "fresh", submodule: true },
          { change: "changed", path: "moved", submodule: true },
          { change: "added", path: "plain.txt" },
          { change: "deleted", path: "removed", submodule: true },
        ],
      );
    } finally {
      r.cleanup();
    }
  });
});
