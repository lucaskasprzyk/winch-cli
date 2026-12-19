import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkCompleteness,
  completenessText,
  parseRequirements,
  resultOf,
  stampVision,
} from "../src/completeness.ts";

// The completeness check is a function of two texts; these tests write both by hand, in the
// line shapes docs/architecture.md fixes ("The plan and its completeness check").

const REQUIREMENTS = `# Add a greeting

- Item: 1
- Description revision: abc

## Criteria

- C1: \`hello\` prints a greeting.
- C2: \`hello --name Ann\` greets Ann.

## Resources

- R1: docs/greeting.md (read 2026-12-07)
- R2: https://example.invalid/style (read 2026-12-07)

## Description

> Say hello.
`;

/** What `winch step plan` wrote before the take (#38): no section of winch's. */
const BARE_REQUIREMENTS = `# Add a greeting

- Item: 1
- Description revision: abc

Say hello.
`;

const COMPLETE = `# Plan

## End state

\`hello\` greets by name.

## Resources

- R1: the wording of the greeting
- R2: nothing

## Phase 1 — Greet

Intent: print a greeting.

- [C1] \`hello\` prints "Hello" — check: agent-command — run \`node hello.js\`

## Phase 2 — Names

Intent: greet by name.

- [C2] \`hello --name Ann\` prints "Hello, Ann" — check: agent-command — run \`node hello.js --name Ann\`
- the greeting reads well — check: human — a person reads it

## Open questions

none
`;

function check(plan: string, requirements = REQUIREMENTS) {
  return checkCompleteness(requirements, plan);
}

describe("the requirements a plan is checked against", () => {
  it("reads the criteria and resources by identifier, and nothing else in those sections", () => {
    assert.deepEqual(parseRequirements(REQUIREMENTS), {
      criteria: ["C1", "C2"],
      resources: ["R1", "R2"],
    });
    assert.deepEqual(
      parseRequirements(
        `# T\n\n## Criteria\n\nSome prose.\n\n- C3: a third\n- not a criterion\n- C3: again\n- C4:\n\n\`\`\`\n## Resources\n- R1: in a fence\n\`\`\`\n\n## Description\n`,
      ),
      { criteria: ["C3"], resources: [] },
    );
  });

  it("reads only the sections before ## Description, whatever comes after it", () => {
    // Below the heading, even text that is not quoted adds nothing: a heading of the same name
    // and a line in the shape of a criterion, also behind a fence that does not close.
    const plain = `${REQUIREMENTS}\n## Criteria\n\n- C9: nobody set this\n\n## Resources\n\n- R9: nor this\n`;
    assert.deepEqual(parseRequirements(plain), {
      criteria: ["C1", "C2"],
      resources: ["R1", "R2"],
    });
    const after = `${REQUIREMENTS}\n\`\`\`\n## Criteria\n\n- C9: nobody set this\n\n## Resources\n\n- R9: nor this\n`;
    assert.deepEqual(parseRequirements(after), {
      criteria: ["C1", "C2"],
      resources: ["R1", "R2"],
    });
    const unclosed = REQUIREMENTS.replace(
      "## Description\n",
      "## Description\n\n```\n## Criteria\n- C9: hidden\n",
    );
    assert.deepEqual(parseRequirements(unclosed), {
      criteria: ["C1", "C2"],
      resources: ["R1", "R2"],
    });
  });

  it("finds neither in a file without ## Description, which holds no section of winch's", () => {
    assert.deepEqual(parseRequirements(BARE_REQUIREMENTS), {
      criteria: [],
      resources: [],
    });
    // A file winch 0.0.1 wrote, whose description carried sections of these names itself.
    const earlier = `${BARE_REQUIREMENTS}\n## Criteria\n\n- C1: the description's own\n\n## Resources\n\n- R1: docs/spec.md\n`;
    assert.deepEqual(parseRequirements(earlier), {
      criteria: [],
      resources: [],
    });
  });
});

describe("the completeness check", () => {
  it("finds a plan complete when every part is there, and lists the conditions a person checks", () => {
    const result = check(COMPLETE);
    assert.deepEqual(result, {
      missing: [],
      questions: [],
      human: ["phase 2: the greeting reads well"],
      redo: [],
    });
    assert.equal(resultOf(result), "complete");
  });

  it("holds the other parts when the requirements have no criteria and no resources", () => {
    const plan = COMPLETE.replace(/\[C\d\] /g, "").replace(
      /## Resources\n\n- R1: .*\n- R2: nothing\n/,
      "",
    );
    assert.equal(resultOf(check(plan, BARE_REQUIREMENTS)), "complete");
    assert.deepEqual(check(COMPLETE, BARE_REQUIREMENTS).missing, [
      '"## Resources" has an entry for R1, which requirements.md does not list.',
      '"## Resources" has an entry for R2, which requirements.md does not list.',
      'Phase 1 names C1 in "[C1] `hello` prints "Hello" — check: agent-command — run `node hello.js`", which requirements.md does not list.',
      'Phase 2 names C2 in "[C2] `hello --name Ann` prints "Hello, Ann" — check: agent-command — run `node hello.js --name Ann`", which requirements.md does not list.',
    ]);
    const unchecked = plan.replace(" — check: human — a person reads it", "");
    assert.deepEqual(check(unchecked, BARE_REQUIREMENTS).missing, [
      'Phase 2: "the greeting reads well" has no "check: <kind> — <how>" with a kind of agent-command, agent-product, human.',
    ]);
  });

  it("names a criterion no condition names", () => {
    const result = check(COMPLETE.replace("[C2] ", ""));
    assert.deepEqual(result.missing, [
      "C2 of requirements.md is assigned to no condition: name it as [C2] at the start of the condition that shows it.",
    ]);
    assert.equal(resultOf(result), "incomplete");
  });

  it("takes several criteria in one condition, and refuses one the requirements do not have or a label that is none", () => {
    const both = COMPLETE.replace("[C1]", "[C1, C2]").replace("[C2] ", "");
    assert.equal(resultOf(check(both)), "complete");
    const unknown = COMPLETE.replace("[C1]", "[C1,C7]");
    assert.deepEqual(check(unknown).missing, [
      'Phase 1 names C7 in "[C1,C7] `hello` prints "Hello" — check: agent-command — run `node hello.js`", which requirements.md does not list.',
    ]);
    const label = COMPLETE.replace("[C1]", "[C1, criterion 2]");
    assert.match(
      check(label).missing.join("\n"),
      /names "criterion 2" in .* which is not a criterion: name them as \[C1\] or \[C1, C2\]\./,
    );
  });

  it("names a resource without an entry, an entry without content, and an entry for a resource the requirements lack", () => {
    assert.deepEqual(
      check(COMPLETE.replace("- R2: nothing\n", "- R2:\n- R3: more\n")).missing,
      [
        '"## Resources" has an entry for R3, which requirements.md does not list.',
        'R2 of requirements.md has no entry in "## Resources": write "- R2: " and what the plan takes from it, or "nothing".',
      ],
    );
    assert.deepEqual(
      check(COMPLETE.replace(/## Resources\n\n- R1: .*\n- R2: nothing\n/, ""))
        .missing,
      [
        'R1 of requirements.md has no entry in "## Resources": write "- R1: " and what the plan takes from it, or "nothing".',
        'R2 of requirements.md has no entry in "## Resources": write "- R2: " and what the plan takes from it, or "nothing".',
      ],
    );
  });

  it("names a condition without a check, with a kind it does not know, or without how", () => {
    const plan = COMPLETE.replace(
      " — check: agent-command — run `node hello.js`\n",
      "\n- [C1] it is quick — check: robot — time it\n- [C1] it is short — check: agent-product\n",
    );
    assert.deepEqual(check(plan).missing, [
      'Phase 1: "[C1] `hello` prints "Hello"" has no "check: <kind> — <how>" with a kind of agent-command, agent-product, human.',
      'Phase 1: "[C1] it is quick — check: robot — time it" has no "check: <kind> — <how>" with a kind of agent-command, agent-product, human.',
      'Phase 1: "[C1] it is short — check: agent-product" has "check: agent-product" but does not say how it is checked.',
    ]);
  });

  it("joins a condition written over several lines", () => {
    const plan = COMPLETE.replace(
      " — check: agent-command — run `node hello.js`",
      "\n  — check: agent-command —\n  run `node hello.js`",
    );
    assert.equal(resultOf(check(plan)), "complete");
  });

  it("needs an end state, phases numbered from 1 with an intent and conditions, and one section of each", () => {
    const plan = COMPLETE.replace("`hello` greets by name.\n", "")
      .replace("## Phase 2 — Names", "## Phase 3 — Names")
      .replace("Intent: print a greeting.\n", "")
      .replace(
        "## Open questions",
        "## End state\n\nAgain.\n\n## Open questions",
      );
    assert.deepEqual(check(plan).missing, [
      'plan.md has 2 sections "## End state"; write one.',
      '"## End state" is empty: say what is true when the item is done.',
      "The phases are numbered 1, 3; number them 1, 2, … in order, once each.",
      'Phase 1 has no "Intent:" line with its intent.',
    ]);
    const bare = "# Plan\n\nSomething.\n";
    assert.deepEqual(check(bare, BARE_REQUIREMENTS).missing, [
      'plan.md has no "## End state": say what is true when the item is done.',
      'plan.md has no phase: write "## Phase 1 — <title>" with an "Intent:" line and its conditions.',
      'plan.md has no "## Open questions": write "none", or list the questions a person must answer.',
    ]);
    const empty = COMPLETE.replace(
      "- the greeting reads well — check: human — a person reads it\n",
      "",
    ).replace(/- \[C2\].*\n/, "");
    assert.deepEqual(check(empty).missing, [
      'Phase 2 has no condition: write "- <condition> — check: <kind> — <how>" lines.',
      "C2 of requirements.md is assigned to no condition: name it as [C2] at the start of the condition that shows it.",
    ]);
  });

  it("reads none in its forms, and an open question as a list item or as text", () => {
    for (const none of ["none", "None.", "- none", "NONE"]) {
      const plan = COMPLETE.replace(/none\n$/, `${none}\n`);
      assert.equal(resultOf(check(plan)), "complete", none);
    }
    const listed = COMPLETE.replace(
      /none\n$/,
      "- Should the greeting be in English or Polish?\n  The owner decides.\n- How long may it be?\n",
    );
    assert.deepEqual(check(listed).questions, [
      "Should the greeting be in English or Polish? The owner decides.",
      "How long may it be?",
    ]);
    assert.equal(resultOf(check(listed)), "open-question");
    const prose = COMPLETE.replace(/none\n$/, "Which language?\n");
    assert.deepEqual(check(prose).questions, ["Which language?"]);
    const empty = COMPLETE.replace(/none\n$/, "\n");
    assert.deepEqual(check(empty).missing, [
      '"## Open questions" is empty: write "none", or list the questions a person must answer.',
    ]);
  });

  it("stops on an open question also when other parts are missing", () => {
    const plan = COMPLETE.replace("[C2] ", "").replace(
      /none\n$/,
      "- Which language?\n",
    );
    const result = check(plan);
    assert.equal(resultOf(result), "open-question");
    assert.equal(
      completenessText(result),
      "plan.md is not complete. Missing:\n- C2 of requirements.md is assigned to no condition: name it as [C2] at the start of the condition that shows it.\n\nplan.md has open questions, which a person must answer:\n- Which language?\n",
    );
  });

  it("does not take a heading or a list item inside a fence as part of the plan", () => {
    const plan = COMPLETE.replace(
      "## Open questions",
      "```md\n## Open questions\n\n- Fake?\n```\n\n## Open questions",
    );
    assert.equal(resultOf(check(plan)), "complete");
  });

  it("takes the last check: that follows a separator, so a condition may hold check: in its own words", () => {
    const plan = COMPLETE.replace(
      '[C1] `hello` prints "Hello" — check: agent-command — run `node hello.js`',
      "[C1] `npm run check:unit` passes — check: agent-command — run `npm run check:unit`",
    );
    assert.equal(resultOf(check(plan)), "complete");
    const unseparated = COMPLETE.replace(
      "— check: agent-command — run `node hello.js`",
      "check: agent-command — run `node hello.js`",
    );
    assert.deepEqual(check(unseparated).missing, [
      'Phase 1: "[C1] `hello` prints "Hello" check: agent-command — run `node hello.js`" has no "check: <kind> — <how>" with a kind of agent-command, agent-product, human.',
    ]);
  });

  it("does not take a Markdown link at the start of a condition for its criteria", () => {
    const plan = COMPLETE.replace(
      "- the greeting reads well",
      "- [README.md](README.md) says how to greet",
    );
    assert.equal(resultOf(check(plan)), "complete");
    assert.deepEqual(check(plan).human, [
      "phase 2: [README.md](README.md) says how to greet",
    ]);
  });

  it("does not take a line that opens with three backticks and holds more of them for a fence", () => {
    const plan = COMPLETE.replace(
      "Intent: print a greeting.\n",
      "Intent: print a greeting.\n\n```hello``` prints a greeting.\n",
    );
    assert.equal(resultOf(check(plan)), "complete");
    const requirements = REQUIREMENTS.replace(
      "## Criteria\n\n",
      "## Criteria\n\n```hello``` says hello.\n\n",
    );
    assert.deepEqual(parseRequirements(requirements), {
      criteria: ["C1", "C2"],
      resources: ["R1", "R2"],
    });
    // A tilde fence may hold backticks after its run; it still opens a block.
    const tilde = COMPLETE.replace(
      "## Open questions",
      "~~~ `md`\n## Open questions\n\n- Fake?\n~~~\n\n## Open questions",
    );
    assert.equal(resultOf(check(tilde)), "complete");
  });

  it("does not read ## Vision, which is winch's", () => {
    const plan = `${COMPLETE}\n## Vision\n\n- [C9] a condition — check: nothing\n`;
    assert.equal(resultOf(check(plan)), "complete");
  });
});

describe("the vision winch writes into a plan", () => {
  it("adds the section at the end, with the path or none in repo, and changes no other byte", () => {
    assert.equal(
      stampVision("# Plan\n\nText.\n\n\n", null),
      "# Plan\n\nText.\n\n\n\n## Vision\n\nnone in repo\n",
    );
    // Only a last line without a line ending gets one.
    assert.equal(
      stampVision("# Plan\n\nText.", "docs/vision.md"),
      "# Plan\n\nText.\n\n## Vision\n\ndocs/vision.md\n",
    );
    // Stamping a stamped plan again changes nothing but the value.
    const once = stampVision("# Plan\n\nText.\n\n", null);
    assert.equal(stampVision(once, null), once);
  });

  it("replaces every section the agent put under that heading, whatever its case, and keeps a fenced one", () => {
    const plan =
      "# Plan\n\n## Vision\n\nI read it.\n```\n## End state\n```\n\n## End state\n\nDone.\n\n## vision \n\nAgain.\n\n```\n## Vision\n```\n";
    assert.equal(
      stampVision(plan, "docs/product.md"),
      "# Plan\n\n## End state\n\nDone.\n\n## Vision\n\ndocs/product.md\n",
    );
    const fenced = "# Plan\n\n```\n## Vision\n```\n";
    assert.equal(
      stampVision(fenced, null),
      "# Plan\n\n```\n## Vision\n```\n\n## Vision\n\nnone in repo\n",
    );
  });

  it("leaves the agent's line endings as they are, its last one included", () => {
    assert.equal(
      stampVision(
        "# Plan\r\n\r\n## Vision\r\n\r\nx\r\n## End state\r\n\r\nDone.\r\n",
        null,
      ),
      "# Plan\r\n\r\n## End state\r\n\r\nDone.\r\n\n## Vision\n\nnone in repo\n",
    );
  });

  it("ends the agent's ## Vision at a heading of the first level too", () => {
    assert.equal(
      stampVision("## Vision\n\nMine.\n\n# Appendix\n\nKept.\n", null),
      "# Appendix\n\nKept.\n\n## Vision\n\nnone in repo\n",
    );
  });
});

describe("a plan written again after a review (#40)", () => {
  it("keeps an answer to a finding, on its own line after a condition, out of the condition and of the questions", () => {
    const answered = COMPLETE.replace(
      "— check: agent-command — run `node hello.js`\n",
      "— check: agent-command — run `node hello.js`\n\nAnswer to F1: `node hello.js` is the command the phase adds, so the phase agent may run it.\n",
    );
    assert.notEqual(answered, COMPLETE);
    assert.deepEqual(check(answered), check(COMPLETE));
    assert.deepEqual(check(answered).missing, []);
    assert.deepEqual(check(answered).questions, []);
  });

  it("takes an answer indented under a condition as part of that condition, which the plan skill forbids", () => {
    const noHow = COMPLETE.replace(
      "— check: agent-command — run `node hello.js`\n",
      "— check: agent-command —\n",
    );
    assert.match(
      check(noHow).missing.join("\n"),
      /does not say how it is checked/,
    );
    // Indented, the answer becomes the condition's <how>; on its own line after a blank line it does not.
    assert.deepEqual(
      check(
        noHow.replace(
          "— check: agent-command —\n",
          "— check: agent-command —\n  Answer to F1: run `npm test`.\n",
        ),
      ).missing,
      [],
    );
    assert.match(
      check(
        noHow.replace(
          "— check: agent-command —\n",
          "— check: agent-command —\n\nAnswer to F1: run `npm test`.\n",
        ),
      ).missing.join("\n"),
      /does not say how it is checked/,
    );
  });

  it("takes an answer written under ## Open questions as an open question, which the plan skill forbids", () => {
    const misplaced = COMPLETE.replace(
      "## Open questions\n\nnone\n",
      "## Open questions\n\nnone\n\nAnswer to F2: the plan keeps two phases.\n",
    );
    assert.notDeepEqual(check(misplaced).questions, []);
  });
});

describe("the commands an agent-command condition names, against the setup's checks", () => {
  const CHECKS = ["npm run check:phase"];
  const withChecks = (plan: string) =>
    checkCompleteness(REQUIREMENTS, plan, CHECKS);
  /** COMPLETE with the how of its two agent-command conditions replaced. */
  const planWith = (first: string, second = "run `npm run check:phase`") =>
    COMPLETE.replace("run `node hello.js`", first).replace(
      "run `node hello.js --name Ann`",
      second,
    );
  const line = (phase: number, span: string) =>
    `Phase ${phase}: the command \`${span}\` is not one of the setup's checks (\`npm run check:phase\`); the agent of a phase may run only those, exactly as written.`;

  it("reports each command outside the checks, naming the phase, the code span and the checks", () => {
    const plan = planWith(
      "run `git diff --stat`, then `grep -n TOKEN_RESERVE_MINUTES src/a.ts`",
      "run `git diff --stat` and `git diff --stat main`, then `npm run check`",
    );
    assert.deepEqual(withChecks(plan).missing, [
      line(1, "git diff --stat"),
      line(1, "grep -n TOKEN_RESERVE_MINUTES src/a.ts"),
      line(2, "git diff --stat"),
      line(2, "git diff --stat main"),
      line(2, "npm run check"),
    ]);
  });

  it("reports a command of every word on the list, and one that starts like a check", () => {
    const words = [
      "git",
      "grep",
      "rg",
      "find",
      "sed",
      "awk",
      "diff",
      "wc",
      "ls",
      "cat",
      "head",
      "tail",
      "jq",
      "gh",
      "sh",
      "bash",
      "npx",
      "npm",
    ];
    for (const word of words) {
      assert.deepEqual(
        withChecks(planWith(`run \`${word} x\``)).missing,
        [line(1, `${word} x`)],
        word,
      );
    }
  });

  it("reports nothing for the check written exactly, with blanks at its ends", () => {
    assert.deepEqual(
      withChecks(planWith("run `npm run check:phase`")).missing,
      [],
    );
    assert.deepEqual(
      withChecks(planWith("run ` npm run check:phase `")).missing,
      [],
    );
  });

  it("reports nothing for a lone word, a file name or quoted text", () => {
    for (const how of [
      "read the `git` wrapper",
      "read `grep`",
      "read `src/github/token.ts`",
      "it prints `Hello, Ann!`",
      "it holds `node hello.js --name Ann`",
    ]) {
      assert.deepEqual(withChecks(planWith(how)).missing, [], how);
    }
  });

  it("reads only the how of an agent-command condition", () => {
    const before = COMPLETE.replace(
      '`hello` prints "Hello" — check: agent-command',
      "`git diff --stat` shows nothing — check: agent-command",
    );
    assert.deepEqual(withChecks(before).missing, []);
    const human = COMPLETE.replace(
      "— check: human — a person reads it",
      "— check: human — a person runs `git diff --stat`",
    );
    assert.equal(withChecks(human).missing.length, 1);
    const product = human.replace("check: human", "check: agent-product");
    assert.deepEqual(withChecks(product).missing, []);
  });

  it("behaves as before without the checks", () => {
    assert.deepEqual(check(planWith("run `git diff --stat`")).missing, []);
  });
});

describe("a human condition whose how a command or the diff decides, against the setup's checks", () => {
  const CHECKS = ["npm run check:phase"];
  const withChecks = (plan: string, checks: readonly string[] = CHECKS) =>
    checkCompleteness(REQUIREMENTS, plan, checks);
  /** COMPLETE with the how of its human condition replaced. */
  const humanWith = (how: string) =>
    COMPLETE.replace(
      "— check: human — a person reads it",
      `— check: human — ${how}`,
    );
  const CONDITION = "the greeting reads well";
  const TAIL =
    'which decides it without a person; write what a file must hold as check: agent-command with the file to read, and the files the change touches, its size or a file it leaves unchanged in "## End state", which the code review holds against the diff; a criterion that only the change\'s scope shows goes on a check: agent-command condition whose how asks you to state, under it in the phase file, the files you edited and your own count of changed lines, which the code review holds against the diff.';
  const line = (names: string) =>
    `Phase 2: "${CONDITION}" is check: human, but its how names ${names}, ${TAIL}`;
  // The how of #149's [C3] and of the last condition of #157, word for word.
  const HOW_149 =
    "a person reads the diff of the phase's commit: only those two files changed, and added plus removed lines are under 30. The agent states in its phase file the files it edited and its own count of changed lines per file.";
  const HOW_157 =
    "a person reads the sentence in `git diff origin/main -- docs/architecture.md` and decides it is accurate and sits where GitHub requests are described";

  it("refuses the how of #149's condition, naming the diff", () => {
    const found = withChecks(humanWith(HOW_149));
    assert.deepEqual(found.missing, [line("the diff")]);
    assert.deepEqual(found.human, [`phase 2: ${CONDITION}`]);
  });

  it("refuses the how of #157's condition, naming the command", () => {
    const found = withChecks(humanWith(HOW_157));
    assert.deepEqual(found.missing, [
      line("the command `git diff origin/main -- docs/architecture.md`"),
    ]);
    assert.deepEqual(found.human, [`phase 2: ${CONDITION}`]);
  });

  it("refuses a how naming one of the checks, and the word diffs in any letter case", () => {
    assert.deepEqual(
      withChecks(humanWith("a person runs `npm run check:phase`")).missing,
      [line("the command `npm run check:phase`")],
    );
    assert.deepEqual(
      withChecks(humanWith("a person reads the DIFFS")).missing,
      [line("the diff")],
    );
    assert.deepEqual(withChecks(humanWith("a person reads a Diff")).missing, [
      line("the diff"),
    ]);
  });

  it("checks the span first, one line per condition", () => {
    const found = withChecks(
      humanWith("a person reads the diff and runs `git log -1` and `ls -l`"),
    );
    assert.deepEqual(found.missing, [line("the command `git log -1`")]);
  });

  it("gives no missing line for #149's condition written as agent-command naming the phase file", () => {
    // Without its [C3]: REQUIREMENTS has no such criterion.
    const condition =
      "The diff is under 30 lines and only in `src/pull-request.ts` and `test/metrics-ci.test.ts`";
    const plan = COMPLETE.replace(
      `${CONDITION} — check: human — a person reads it`,
      `${condition} — check: agent-command — read \`phases/1.md\`: under this condition the agent states the files it edited and its own count of changed lines, which the code review holds against the diff`,
    );
    assert.ok(plan.includes(`- ${condition} — check: agent-command — `));
    const found = withChecks(plan, ["npm run check"]);
    assert.deepEqual(found.missing, []);
    assert.deepEqual(found.human, []);
  });

  it("gives no missing line for a how that names neither a command nor the diff", () => {
    for (const how of [
      "a person reads it",
      "a person reads `docs/architecture.md` and decides the sentence is accurate",
      "a person reads the `git` wrapper",
      "a person reads `src/diff-view.ts`",
      "a person judges how different the two messages read",
    ]) {
      const found = withChecks(humanWith(how));
      assert.deepEqual(found.missing, [], how);
      assert.deepEqual(found.human, [`phase 2: ${CONDITION}`], how);
    }
  });

  it("does not read the how without the checks", () => {
    const found = check(humanWith(HOW_157));
    assert.deepEqual(found.missing, []);
    assert.deepEqual(found.human, [`phase 2: ${CONDITION}`]);
  });
});
