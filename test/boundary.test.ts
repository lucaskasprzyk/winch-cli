import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allowance,
  type BoundaryAt,
  type BoundaryPath,
  coveringEntry,
  decisionsOnly,
  outOfBounds,
  reservedPlace,
} from "../src/boundary.ts";
import { nameOf } from "../src/change.ts";
import {
  artifactFor,
  RESERVED_PLACES,
  STEP_INPUTS,
  STEP_RULES,
  STEPS,
  stepRules,
} from "../src/steps.ts";

const ITEM = ".winch/items/1-add-a-greeting";

function at(step: string, phase: number | null = null): BoundaryAt {
  const rules = stepRules(step);
  assert.ok(rules !== null, step);
  return { rules, itemDir: ITEM, phase };
}

function file(path: string): BoundaryPath {
  return { path, utf8: true, standing: { kind: "file" } };
}

function link(path: string, target: string): BoundaryPath {
  return { path, utf8: true, standing: { kind: "link", target } };
}

const noDecisions = () => "not asked";

describe("the rules of each step (#41)", () => {
  it("has a row for every step that has inputs, every registered step among them", () => {
    assert.deepEqual(
      Object.keys(STEP_RULES).sort(),
      Object.keys(STEP_INPUTS).sort(),
    );
    for (const name of Object.keys(STEPS)) {
      assert.ok(stepRules(name) !== null, name);
    }
    assert.equal(stepRules("toString"), null);
  });

  it("are the two tables of the issue", () => {
    const row = (name: string) => {
      const rules = stepRules(name);
      return rules === null
        ? null
        : [
            rules.itemFiles.join(","),
            rules.decisionLines.join(","),
            rules.code,
            rules.checks,
            rules.commits,
          ];
    };
    assert.deepEqual(row("plan"), ["plan.md", "", false, false, "artifact"]);
    assert.deepEqual(row("plan-review"), [
      "plan-review.md",
      "",
      false,
      false,
      "artifact",
    ]);
    assert.deepEqual(row("phase"), [
      "phases/{phase}.md",
      "",
      true,
      true,
      "change",
    ]);
    assert.deepEqual(row("review"), [
      "review.md",
      "",
      false,
      false,
      "artifact",
    ]);
    assert.deepEqual(row("fix"), ["", "review.md", true, true, "change"]);
    assert.deepEqual(RESERVED_PLACES, [
      ".github/workflows/",
      ".claude/",
      ".codex/",
      ".agents/",
      ".winch/",
    ]);
  });
});

describe("the artifact of a phase (#41)", () => {
  it("names the file of the attempt's phase, and leaves a step without {phase} as it is", () => {
    const phase = {
      skill: "winch-plan",
      artifact: "phases/{phase}.md",
      scope: "item" as const,
    };
    assert.equal(artifactFor(phase, 3).artifact, "phases/3.md");
    assert.equal(phase.artifact, "phases/{phase}.md");
    assert.throws(() => artifactFor(phase, undefined), /needs a phase/);
    const plan = STEPS.plan;
    assert.ok(plan !== undefined);
    assert.equal(artifactFor(plan, undefined), plan);
  });
});

describe("the boundary of a path (#41)", () => {
  it("lets each step change only what its row names", () => {
    const yes = (step: string, path: string, phase: number | null = null) =>
      allowance(path, at(step, phase));
    assert.equal(yes("plan", `${ITEM}/plan.md`), "yes");
    assert.equal(yes("plan-review", `${ITEM}/plan-review.md`), "yes");
    assert.equal(yes("review", `${ITEM}/review.md`), "yes");
    assert.equal(yes("phase", `${ITEM}/phases/2.md`, 2), "yes");
    assert.equal(yes("phase", "src/app.ts", 2), "yes");
    assert.equal(yes("fix", "src/app.ts"), "yes");
    assert.equal(yes("fix", `${ITEM}/review.md`), "decisions");
    const never: [string, string, number | null][] = [
      ["plan", `${ITEM}/notes.md`, null],
      ["plan", "src/app.ts", null],
      ["plan", `${ITEM}/requirements.md`, null],
      ["review", `${ITEM}/plan.md`, null],
      ["plan-review", `${ITEM}/plan.md`, null],
      ["phase", `${ITEM}/phases/1.md`, 2],
      ["phase", `${ITEM}/plan.md`, 2],
      ["phase", `${ITEM}/plan-review.md`, 2],
      ["phase", `${ITEM}/review.md`, 2],
      ["phase", `${ITEM}/execution-record.json`, 2],
      ["fix", `${ITEM}/phases/1.md`, null],
      ["fix", `${ITEM}/plan.md`, null],
      ["phase", ".winch/items/2-other/plan.md", 2],
      ["phase", ".winch/setup.yaml", 2],
      ["phase", ".github/workflows/ci.yml", 2],
      ["fix", ".claude/settings.json", null],
      ["fix", ".codex/hooks.json", null],
      ["phase", ".agents/skills/x/SKILL.md", 2],
    ];
    for (const [step, path, phase] of never) {
      assert.equal(typeof yes(step, path, phase), "object", `${step} ${path}`);
    }
  });

  it("takes the reserved places as prefixes, the places themselves and what stands on the way to them", () => {
    assert.equal(
      reservedPlace(".github/workflows/ci.yml"),
      ".github/workflows/",
    );
    assert.equal(reservedPlace(".github/workflows"), ".github/workflows/");
    assert.equal(reservedPlace(".github"), ".github/workflows/");
    assert.equal(reservedPlace(".claude"), ".claude/");
    assert.equal(reservedPlace(".winch"), ".winch/");
    assert.equal(reservedPlace(".github/CODEOWNERS"), null);
    assert.equal(reservedPlace(".github/workflowsx/a.yml"), null);
    assert.equal(reservedPlace(".claudex"), null);
    assert.equal(reservedPlace("docs/.claude/x"), null);
    assert.deepEqual(allowance(".github", at("phase", 1)), {
      why: "it stands on the way to the reserved place .github/workflows/",
    });
  });

  it("takes the reserved places without regard to ASCII letter case (review round 1)", () => {
    assert.equal(reservedPlace(".CLAUDE/settings.json"), ".claude/");
    assert.equal(
      reservedPlace(".GitHub/Workflows/ci.yml"),
      ".github/workflows/",
    );
    assert.equal(reservedPlace(".GITHUB"), ".github/workflows/");
    assert.equal(reservedPlace(".Winch/items/2-other/plan.md"), ".winch/");
    assert.equal(reservedPlace(".claudé/x"), null);
    assert.deepEqual(allowance(".Agents/skills/x/SKILL.md", at("phase", 1)), {
      why: "it is in the reserved place .agents/",
    });
    assert.deepEqual(allowance(".GITHUB", at("phase", 1)), {
      why: "it stands on the way to the reserved place .github/workflows/",
    });
    // This item's own file in another letter case is not the item's file: it is reserved.
    assert.equal(
      typeof allowance(`.WINCH/items/1-add-a-greeting/plan.md`, at("plan")),
      "object",
    );
    const outside = outOfBounds(
      [link("src/a", "../.Claude/settings.json")],
      at("phase", 1),
      noDecisions,
    );
    assert.equal(outside.length, 1);
  });

  it("folds a letter outside ASCII that a file system folds to a letter of a reserved name (review round 2)", () => {
    assert.equal(reservedPlace(".agent\u017f/x"), ".agents/");
    assert.equal(
      reservedPlace(".github/workflow\u017f/x"),
      ".github/workflows/",
    );
    assert.equal(reservedPlace(".codex/\u212a"), ".codex/");
    assert.equal(reservedPlace(".winc\u0127/x"), null);
    assert.deepEqual(allowance(".agent\u017f/SKILL.md", at("phase", 1)), {
      why: "it is in the reserved place .agents/",
    });
  });

  it("finds the entry of a list that covers a path: itself, below it, on the way to it, in any letter case (#177)", () => {
    const list = ["templates/", "package.json", "docs/CODEOWNERS"];
    // The entry itself, with and without the `/` at its end.
    assert.equal(coveringEntry("templates", list), "templates/");
    assert.equal(coveringEntry("templates", ["templates"]), "templates");
    assert.equal(coveringEntry("package.json", list), "package.json");
    // A path below it.
    assert.equal(coveringEntry("templates/winch.yml", list), "templates/");
    assert.equal(
      coveringEntry("templates/a/b.yml", ["templates"]),
      "templates",
    );
    // A name on the way to it.
    assert.equal(coveringEntry("docs", list), "docs/CODEOWNERS");
    assert.equal(
      coveringEntry("docs", ["docs/CODEOWNERS/"]),
      "docs/CODEOWNERS/",
    );
    // Another letter case, in the entry and in the path.
    assert.equal(coveringEntry("TEMPLATES/Winch.yml", list), "templates/");
    assert.equal(coveringEntry("templates/x", ["Templates/"]), "Templates/");
    assert.equal(coveringEntry("Package.JSON", list), "package.json");
    // Not covered.
    assert.equal(coveringEntry("templates2/x", list), null);
    assert.equal(coveringEntry("templates2", ["templates"]), null);
    assert.equal(coveringEntry("package.json5", list), null);
    assert.equal(coveringEntry("src/templates/x", list), null);
    assert.equal(coveringEntry("docs/other", list), null);
    assert.equal(coveringEntry("x", []), null);
    // The first entry that covers it, in the list's order.
    assert.equal(coveringEntry("a/b", ["a/b", "a/"]), "a/b");
  });

  it("judges a link whose target ends in slashes as the directory it names (review round 2)", () => {
    const outside = (change: BoundaryPath) =>
      outOfBounds([change], at("phase", 1), noDecisions).map((o) => o.why);
    assert.deepEqual(outside(link("src/l", "../.github/")), [
      "it is a symbolic link to .github, which the step may not change",
    ]);
    assert.deepEqual(outside(link("src/l", "../.GITHUB//")), [
      "it is a symbolic link to .GITHUB, which the step may not change",
    ]);
    assert.deepEqual(outside(link("src/l", "../")), [
      "it is a symbolic link to the repository root",
    ]);
    assert.deepEqual(outside(link("src/l", "lib/")), []);
  });

  it("judges a link by where it points too", () => {
    const outside = (change: BoundaryPath) =>
      outOfBounds([change], at("phase", 1), noDecisions).map((o) => o.why);
    assert.deepEqual(outside(link("src/a.ts", "b.ts")), []);
    assert.deepEqual(outside(link("src/a.ts", "../lib/b.ts")), []);
    assert.deepEqual(outside(link("src/a.ts", "../.github/workflows/ci.yml")), [
      "it is a symbolic link to .github/workflows/ci.yml, which the step may not change",
    ]);
    assert.deepEqual(outside(link("src/a", "../.github")), [
      "it is a symbolic link to .github, which the step may not change",
    ]);
    assert.deepEqual(outside(link("src/a", `../${ITEM}/plan.md`)), [
      `it is a symbolic link to ${ITEM}/plan.md, which the step may not change`,
    ]);
    assert.deepEqual(outside(link("src/a", "/etc/passwd")), [
      "it is a symbolic link to the absolute path /etc/passwd",
    ]);
    assert.deepEqual(outside(link("src/a", "../../x")), [
      "it is a symbolic link out of the repository (../../x)",
    ]);
    assert.deepEqual(outside(link("src/a", "..")), [
      "it is a symbolic link to the repository root",
    ]);
    // In a reserved place, the link is out of bounds by its own path.
    assert.deepEqual(outside(link(".claude", "src")), [
      "it is in the reserved place .claude/",
    ]);
  });

  it("reads a name git gives as bytes that are not UTF-8 as such, without a file system that holds one (review round 1)", () => {
    const named = nameOf(
      Buffer.from([0x73, 0x72, 0x63, 0x2f, 0xff, 0x2e, 0x74, 0x73]),
    );
    assert.equal(named.utf8, false);
    assert.equal(named.path, "src/\ufffd.ts");
    assert.deepEqual(nameOf(Buffer.from('src/a b"c\nd.txt')), {
      path: 'src/a b"c\nd.txt',
      utf8: true,
    });
    assert.deepEqual(
      outOfBounds(
        [{ path: named.path, utf8: named.utf8, standing: { kind: "file" } }],
        at("phase", 1),
        noDecisions,
      ).map((o) => o.why),
      ["its name is not UTF-8"],
    );
  });

  it("keeps out a name that is not UTF-8, a repository inside and what is neither a file nor a link", () => {
    const changes: BoundaryPath[] = [
      { path: "src/�.ts", utf8: false, standing: { kind: "file" } },
      { path: "src/sub", utf8: true, standing: { kind: "directory" } },
      {
        path: "src/fifo",
        utf8: true,
        standing: { kind: "other", what: "neither a file nor a link" },
      },
      { path: "src/gone.ts", utf8: true, standing: { kind: "absent" } },
      file("src/ok.ts"),
    ];
    assert.deepEqual(
      outOfBounds(changes, at("phase", 1), noDecisions).map((o) => o.path),
      ["src/�.ts", "src/sub", "src/fifo"],
    );
  });

  it("asks about the Decision: lines only for a fix's review.md that is still a file", () => {
    const asked: string[] = [];
    const ask = (path: string) => {
      asked.push(path);
      return null;
    };
    const review = `${ITEM}/review.md`;
    assert.deepEqual(outOfBounds([file(review)], at("fix"), ask), []);
    assert.deepEqual(asked, [review]);
    assert.deepEqual(
      outOfBounds(
        [{ path: review, utf8: true, standing: { kind: "absent" } }],
        at("fix"),
        ask,
      ).map((o) => o.why),
      ["only its Decision: lines may change, and it is gone"],
    );
  });
});

describe("the Decision: lines of review.md (#41)", () => {
  const before = Buffer.from(
    "# Review\n\n- R1: rename the flag\n  Decision: \n- R2: add a test\n",
  );
  it("lets a fix write, change and add Decision: lines", () => {
    assert.equal(
      decisionsOnly(
        "review.md",
        before,
        Buffer.from(
          "# Review\n\n- R1: rename the flag\n  Decision: done in a1b2\n- R2: add a test\nDecision: not needed\n",
        ),
      ),
      null,
    );
  });

  it("refuses any other change, a review.md that was not there, and one the fix wrote whole", () => {
    assert.match(
      decisionsOnly(
        "review.md",
        before,
        Buffer.from(
          "# Review\n\n- R1: rename nothing\n  Decision: done\n- R2: add a test\n",
        ),
      ) ?? "",
      /may change only the Decision: lines of review\.md/,
    );
    assert.match(
      decisionsOnly("review.md", null, Buffer.from("# Review\n")) ?? "",
      /did not exist before/,
    );
    assert.equal(
      decisionsOnly("review.md", null, Buffer.from("Decision: x\n")),
      null,
    );
  });
});
