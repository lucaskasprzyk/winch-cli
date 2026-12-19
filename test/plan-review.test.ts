import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { stampBlock } from "../src/block.ts";
import { parsePlanReview, planReviewFacts } from "../src/plan-review.ts";

// winch's check of plan-review.md after the stamp, and the reader the run counts from (#40):
// docs/architecture.md, "The plan review".

const PLAN = "b".repeat(64);
const FIELDS = [
  ["plan-sha256", PLAN],
  ["round", "1"],
  ["profile", '"default"'],
] as const;

function finding(n: number, level: string, parts = PARTS): string {
  return `### F${n}. ${level} — Title ${n}\n\n${parts}\n`;
}
const PARTS =
  "Where: Phase 1, the first condition\nWhat: it names no command.\nWhy: the phase agent cannot decide it.\nFix: name npm test.";

function review(verdict: string, findings: string): string {
  return `# Plan review: X\n\nVerdict: ${verdict}\n\n## Findings\n\n${findings}`;
}

const APPROVE = review("approve", "none\n");
const REQUEST = review(
  "request-changes",
  `${finding(1, "critical")}\n${finding(2, "note")}`,
);

function problems(text: string): string[] {
  return parsePlanReview(stampBlock(text, FIELDS)).problems;
}

describe("the check of plan-review.md (#40)", () => {
  it("passes an approve with no finding and a request for changes with a critical one", () => {
    assert.deepEqual(problems(APPROVE), []);
    assert.deepEqual(problems(REQUEST), []);
    assert.deepEqual(problems(review("approve", `${finding(1, "note")}`)), []);
    // Letter case and emphasis do not change what a field says.
    assert.deepEqual(
      problems(
        review(
          "Approve",
          "### F1. Note — t\n\n- **Where:** a\n- **What:** b\n- **Why:** c\n- **Fix:** d\n",
        ).replace("Verdict:", "**Verdict:**"),
      ),
      [],
    );
    assert.equal(parsePlanReview(REQUEST).verdict, "request-changes");
  });

  it("names the line in the stamped file and the rule of each problem", () => {
    // Five lines of winch's block, then the title, a blank line and the verdict on line 8.
    assert.deepEqual(problems(review("approve", finding(1, "critical"))), [
      "line 8: the verdict is approve, but F1 (line 12) is critical; approve only with no critical finding",
    ]);
    assert.deepEqual(problems(review("request-changes", "none\n")), [
      "line 8: the verdict is request-changes, but no finding is critical; request changes only for a critical finding",
    ]);
  });

  it("refuses request-changes without a critical finding, and approve beside one", () => {
    assert.match(
      problems(review("request-changes", finding(1, "note"))).join("\n"),
      /request-changes, but no finding is critical/,
    );
    assert.match(
      problems(
        review("approve", `${finding(1, "note")}\n${finding(2, "critical")}`),
      ).join("\n"),
      /approve, but F2 \(line \d+\) is critical/,
    );
  });

  it("refuses a verdict in two places, none, or another value", () => {
    assert.match(
      problems(
        APPROVE.replace("## Findings", "Verdict: approve\n\n## Findings"),
      ).join("\n"),
      /^lines 8, 10: 2 verdict lines; a review has one$/m,
    );
    assert.match(
      problems(APPROVE.replace("Verdict: approve", "")).join("\n"),
      /no verdict line/,
    );
    assert.match(
      problems(review("approve with notes", "none\n")).join("\n"),
      /line 8: the verdict "approve with notes" is neither approve nor request-changes/,
    );
    // A verdict in a fence is an example, not a verdict.
    assert.match(
      problems(
        APPROVE.replace("Verdict: approve", "```\nVerdict: approve\n```"),
      ).join("\n"),
      /no verdict line/,
    );
  });

  it("refuses a verdict in a quote, a list, an indented block, a heading or below ## Findings", () => {
    for (const [second, rule] of [
      ["> Verdict: request-changes", /line 10: a block quote \(">"\)/],
      [
        "1. Verdict: request-changes",
        /line 10: a verdict in a list or an indented block/,
      ],
      [
        "- Verdict: request-changes",
        /line 10: a verdict in a list or an indented block/,
      ],
      [
        "* Verdict: request-changes",
        /line 10: a verdict in a list or an indented block/,
      ],
      [
        "    Verdict: request-changes",
        /line 10: a verdict in a list or an indented block/,
      ],
      ["### Verdict: request-changes", /line 10: the verdict is a heading/],
    ] as const) {
      assert.match(
        problems(
          APPROVE.replace("## Findings", `${second}\n\n## Findings`),
        ).join("\n"),
        rule,
        second,
      );
    }
    // A verdict line under a part is never the part's text.
    const fix = problems(
      review(
        "approve",
        finding(
          1,
          "note",
          PARTS.replace(/^Fix: .*$/m, "Fix:\nVerdict: request-changes"),
        ),
      ),
    ).join("\n");
    assert.match(fix, /line 18: a verdict below ## Findings/);
    assert.match(fix, /line 12: F1 has an empty "Fix:" \(line 17\)/);
  });

  it("refuses raw HTML anywhere outside backticks, and a byte order mark, which the rendered file does not show", () => {
    assert.match(
      problems(
        APPROVE.replace(
          "Verdict: approve",
          "<!--\nVerdict: approve\n-->\nVerdict: approve",
        ),
      ).join("\n"),
      /line 8: raw HTML \(a "<" followed by a letter, "\/", "!" or "\?" outside backticks\)/,
    );
    assert.match(
      problems(
        APPROVE.replace("## Findings", "<div hidden>\n\n## Findings"),
      ).join("\n"),
      /line 10: raw HTML/,
    );
    // Inside backticks a "<" is shown as written.
    assert.deepEqual(
      problems(
        APPROVE.replace(
          "# Plan review: X",
          "# Plan review: `<name>` and `a <b> c`",
        ),
      ),
      [],
    );
    assert.match(
      problems(`\uFEFF${APPROVE}`).join("\n"),
      /line 6: a byte order mark/,
    );
    // An agent's own block behind a byte order mark is not dropped, and is refused.
    assert.match(
      problems(`\uFEFF---\nverdict: approve\n---\n${REQUEST}`).join("\n"),
      /line 6: a byte order mark/,
    );
  });

  it("refuses a verdict only in the agent's own block, which winch's block replaces", () => {
    const own = `---\nverdict: approve\n---\n${APPROVE.replace("Verdict: approve\n", "")}`;
    assert.match(problems(own).join("\n"), /no verdict line/);
    // "--- " with a blank opens no block: the text under it is underlined into a heading.
    assert.match(
      problems(
        `--- \nverdict: approve\n---\n${REQUEST.replace(/^Verdict: .*\n/m, "")}`,
      ).join("\n"),
      /line 8: a line of only "-" or "=" right under text/,
    );
  });

  it("refuses every finding heading that is not exactly level 3 under ## Findings", () => {
    const f1 = finding(1, "note");
    for (const [heading, rule] of [
      [
        "#### F2. critical — x",
        /line \d+: "#### F2\. critical — x" is a finding heading of level 4/,
      ],
      ["###### F2. critical — x", /is a finding heading of level 6/],
      [" ### F2. critical — x", /line \d+: F2 has no "Where:"/],
      [
        "#### Details",
        /the heading "#### Details" in ## Findings is no finding/,
      ],
      ["- ### F2. critical — x", /a heading inside a quote or a list item/],
      ["> ### F2. critical — x", /a block quote \(">"\)/],
      ["F2. critical — x\n---", /a line of only "-" or "=" right under text/],
      [
        "### f2. critical — x",
        /the heading "### f2\. critical — x" in ## Findings is no finding/,
      ],
    ] as const) {
      assert.match(
        problems(review("approve", `${f1}\n${heading}\n`)).join("\n"),
        rule,
        heading,
      );
    }
    // " ### F2" with one to three blanks is a heading too: it is counted, so approve fails.
    assert.match(
      problems(
        review("approve", `${f1}\n ### F2. critical — x\n\n${PARTS}\n`),
      ).join("\n"),
      /approve, but F2 \(line \d+\) is critical/,
    );
  });

  it("refuses a finding without a level, one outside ## Findings, and findings out of order", () => {
    assert.match(
      problems(review("request-changes", finding(1, "major"))).join("\n"),
      /is no finding/,
    );
    assert.match(
      problems(
        review("request-changes", `### Phase 1 is vague\n\n${PARTS}\n`),
      ).join("\n"),
      /is no finding/,
    );
    for (const outside of [
      finding(1, "critical"),
      "### f1. critical — x\n",
      "#### F1. critical — x\n",
    ]) {
      assert.match(
        problems(`${APPROVE}\n## Other\n\n${outside}`).join("\n"),
        /stands outside ## Findings/,
        outside,
      );
    }
    assert.match(
      problems(`${APPROVE}\n## F1. critical — x\n`).join("\n"),
      /is a finding heading of level 2/,
    );
    assert.match(
      problems(
        review(
          "request-changes",
          `${finding(2, "critical")}${finding(1, "note")}`,
        ),
      ).join("\n"),
      /line 12: F2 is the first finding; findings are numbered F1, F2, … in order/,
    );
  });

  it("takes the separators the docs list, and no level that runs on into the title", () => {
    for (const title of [
      "F1. critical — t",
      "F1. critical – t",
      "F1. critical: t",
      "F1. critical -- t",
      "F1. critical--t",
      "F1. critical - t",
      "F1 critical — t",
    ]) {
      assert.deepEqual(
        problems(review("request-changes", `### ${title}\n\n${PARTS}\n`)),
        [],
        title,
      );
    }
    assert.match(
      problems(
        review("request-changes", `### F1. critical-ish — t\n\n${PARTS}\n`),
      ).join("\n"),
      /is no finding/,
    );
  });

  it("refuses a finding whose four parts are not each there once with text", () => {
    const without = PARTS.split("\n").slice(1).join("\n");
    assert.match(
      problems(review("request-changes", finding(1, "critical", without))).join(
        "\n",
      ),
      /line 12: F1 has no "Where:"/,
    );
    assert.match(
      problems(
        review(
          "request-changes",
          finding(1, "critical", `${PARTS}\nWhy: again`),
        ),
      ).join("\n"),
      /F1 has "Why:" 2 times \(lines 16, 18\)/,
    );
    assert.match(
      problems(
        review(
          "request-changes",
          finding(1, "critical", PARTS.replace(/^Fix: .*$/m, "Fix:")),
        ),
      ).join("\n"),
      /F1 has an empty "Fix:" \(line 17\)/,
    );
    // A part may go on over the lines after it, a fenced block among them.
    for (const fix of [
      "Fix:\n  name npm test",
      "Fix:\n\n```\n- [C1] x — check: agent-command — run npm test\n```",
    ]) {
      assert.deepEqual(
        problems(
          review(
            "request-changes",
            finding(1, "critical", PARTS.replace(/^Fix: .*$/m, fix)),
          ),
        ),
        [],
        fix,
      );
    }
    // An empty fence is no text, and a part line in a fence is no part.
    assert.match(
      problems(
        review(
          "request-changes",
          finding(1, "critical", PARTS.replace(/^Fix: .*$/m, "Fix:\n```\n```")),
        ),
      ).join("\n"),
      /F1 has an empty "Fix:"/,
    );
    assert.match(
      problems(
        review(
          "request-changes",
          finding(
            1,
            "critical",
            PARTS.replace(/^Fix: .*$/m, "```\nFix: d\n```"),
          ),
        ),
      ).join("\n"),
      /F1 has no "Fix:"/,
    );
  });

  it("refuses a review without ## Findings, with two, or with findings and none", () => {
    assert.match(
      problems("# R\n\nVerdict: approve\n").join("\n"),
      /no "## Findings" section/,
    );
    assert.match(
      problems(`${APPROVE}\n## Findings\n\nnone\n`).join("\n"),
      /lines 10, 14: 2 "## Findings" sections/,
    );
    assert.match(
      problems(review("approve", "")).join("\n"),
      /line 10: ## Findings holds no finding and does not say "none"/,
    );
    for (const findings of [
      `none\n\n${finding(1, "critical")}`,
      `${finding(1, "critical")}\nnone\n`,
    ]) {
      assert.match(
        problems(review("request-changes", findings)).join("\n"),
        /"none" in ## Findings, which holds findings/,
        findings,
      );
    }
    // "none" with emphasis says none, as every other field does.
    for (const none of ["_none_", "**none**", "- none", "None."]) {
      assert.deepEqual(problems(review("approve", `${none}\n`)), [], none);
    }
  });
});

describe("the samples of round 2 of the review of #40, each refused with its line and rule", () => {
  const NOTE = finding(1, "note");
  const FENCE = "```";

  it("a fence in a list item, which the rendered file ends with the item", () => {
    const text = [
      "# Plan review: X",
      "",
      "- The plan, read in full:",
      `  ${FENCE}`,
      "Verdict: request-changes",
      "",
      "## Findings",
      "",
      "### F1. critical — C1 cannot be checked",
      "",
      PARTS,
      "",
      "- Notes:",
      `  ${FENCE}`,
      "  Verdict: approve",
      "  ## Findings",
      "  none",
      "",
    ].join("\n");
    const found = problems(text).join("\n");
    assert.match(
      found,
      /line 9: a fence line that does not start at the left edge/,
    );
    assert.match(
      found,
      /line 22: a fence line that does not start at the left edge/,
    );
    assert.equal(
      planReviewFacts(Buffer.from(stampBlock(text, FIELDS))).verdict,
      undefined,
    );
  });

  it("a fence that is never closed, and a fence line indented by a blank", () => {
    assert.match(
      problems(`${APPROVE}\n${FENCE}\nVerdict: request-changes\n`).join("\n"),
      /line 14: a fence that is never closed/,
    );
    assert.match(
      problems(
        APPROVE.replace(
          "## Findings",
          ` ${FENCE}\nx\n ${FENCE}\n\n## Findings`,
        ),
      ).join("\n"),
      /line 10: a fence line that does not start at the left edge/,
    );
  });

  it("inline HTML: a verdict hidden in an attribute, and a finding in an <h3>", () => {
    const attribute = APPROVE.replace(
      "## Findings",
      'x <a title="\nVerdict: approve\n">Verdict: request-changes</a>\n\n## Findings',
    ).replace("Verdict: approve\n\nx <a", "x <a");
    assert.match(problems(attribute).join("\n"), /line 8: raw HTML/);
    assert.match(
      problems(
        review(
          "approve",
          finding(
            1,
            "note",
            PARTS.replace(
              /^Fix: .*$/m,
              "Fix: tidy. <h3>F2. critical — Missing check</h3>",
            ),
          ),
        ),
      ).join("\n"),
      /line 17: raw HTML/,
    );
  });

  it("a setext heading in a quote", () => {
    assert.match(
      problems(
        review(
          "approve",
          `${NOTE}\n> F2. critical — C1 cannot be checked\n> ---\n`,
        ),
      ).join("\n"),
      /line 19: a block quote \(">"\)/,
    );
  });

  it("a verdict in a * list, and one below ## Findings", () => {
    assert.match(
      problems(APPROVE.replace("Verdict: approve", "* Verdict: approve")).join(
        "\n",
      ),
      /line 8: a verdict in a list or an indented block/,
    );
    assert.match(
      problems(`${APPROVE}\n## Notes\n\nVerdict: approve\n`).join("\n"),
      /line 16: a verdict below ## Findings/,
    );
  });

  it("a part whose text is only a rule", () => {
    for (const rule of ["---", "***", "___", "- - -"]) {
      assert.match(
        problems(
          review(
            "request-changes",
            finding(
              1,
              "critical",
              PARTS.replace(/^Fix: .*$/m, `Fix:\n\n${rule}`),
            ),
          ),
        ).join("\n"),
        /F1 has an empty "Fix:" \(line 17\)/,
        rule,
      );
    }
  });

  it("counts every line whose first word is Verdict, in a fence, a table or bold, beside the verdict line", () => {
    for (const [extra, line] of [
      [`${FENCE}\nVerdict: request-changes\n${FENCE}`, 11],
      ["| Verdict: request-changes |", 10],
      ["**Verdict** request-changes", 10],
      ["VERDICT — request-changes", 10],
    ] as const) {
      assert.match(
        problems(
          APPROVE.replace("## Findings", `${extra}\n\n## Findings`),
        ).join("\n"),
        new RegExp(
          `line ${line}: a line starts with the word "Verdict" beside the verdict line winch counts \\(line 8\\)`,
        ),
        extra,
      );
    }
  });

  it("counts every line whose first word is F<n> beside the finding headings", () => {
    for (const [extra, word] of [
      ["**F2. critical — Missing check**", "F2"],
      ["F2: critical, see above", "F2"],
      ["| f3 | critical |", "f3"],
      [`${FENCE}\nF2. critical — x\n${FENCE}`, "F2"],
    ] as const) {
      assert.match(
        problems(review("approve", `${NOTE}\n${extra}\n`)).join("\n"),
        new RegExp(
          `the line starts with "${word}", but is no finding heading winch counts`,
        ),
        extra,
      );
    }
    // The finding headings themselves, and a part that names a finding later in its line, pass.
    assert.deepEqual(
      problems(
        review(
          "request-changes",
          finding(
            1,
            "critical",
            PARTS.replace("Why: the", "Why: like F2, the"),
          ),
        ),
      ),
      [],
    );
  });
});

describe("the rest of the reader: what the rendered review shows otherwise (#74)", () => {
  const NOTE = finding(1, "note");
  const FENCE = "```";
  /** The approve with `lines` above ## Findings, the first of them on line 10. */
  const above = (lines: string) =>
    problems(APPROVE.replace("## Findings", `${lines}\n\n## Findings`));
  /** A request for changes whose only finding has `fix` in place of its Fix: line, line 17. */
  const withFix = (fix: string) =>
    problems(
      review(
        "request-changes",
        finding(
          1,
          "critical",
          PARTS.replace(/^Fix: .*$/m, () => fix),
        ),
      ),
    );

  it("a: refuses a carriage return without a line feed, in a fence too, and takes \\r\\n", () => {
    assert.deepEqual(
      problems(APPROVE.replace("Verdict: approve\n\n", "Verdict: approve\r")),
      [
        "line 8: a carriage return (U+000D) without a line feed after it, which ends a line here and not in every reader; end each line with a line feed",
      ],
    );
    assert.match(
      above(`${FENCE}\nexit 0\rexit 1\n${FENCE}`).join("\n"),
      /^line 11: a carriage return/m,
    );
    assert.match(problems(`${APPROVE}\r`).join("\n"), /a carriage return/);
    assert.deepEqual(problems(APPROVE.replaceAll("\n", "\r\n")), []);
  });

  it("b: never splits a run of backticks, so raw HTML between runs of other lengths is refused", () => {
    for (const line of [
      "a ```<b>`` c",
      "a ``<b>``` c",
      "a `<b>`` c",
      "a \\`<b>\\` c",
      "a \\\\``<b>` c",
      "`a` <b> `c`",
    ]) {
      assert.match(above(line).join("\n"), /^line 10: raw HTML/m, line);
    }
    for (const line of [
      "a ``<b> ` </b>`` c",
      "a `<b> `` </b>` c",
      "a ``` b `<c>` d",
      "a \\``<b>` c",
      "a `\\` b",
    ]) {
      assert.deepEqual(above(line), [], line);
    }
  });

  it("b: refuses a < in a paragraph whose backticks do not close on the line that opens them", () => {
    // Rendered, `a b` is code and <x> is raw HTML; line 11 alone reads as code around <x>.
    assert.match(
      above("`a\nb` <x> `c`").join("\n"),
      /^line 11: raw HTML|^line 11: a "<" followed by a letter/m,
    );
    assert.deepEqual(above("`a\nb` `<x>` c"), [
      'line 11: raw HTML (a "<" followed by a letter, "/", "!" or "?" outside backticks), which the rendered review may hide or change; put such a "<" inside backticks that open and close on its line',
    ]);
    assert.deepEqual(above("one `\ntwo\nthree ` <x> ` four"), [
      'line 12: a "<" followed by a letter, "/", "!" or "?" in backticks, after backticks on line 10 that do not close on that line, so the rendered review may take other text for code and this for raw HTML; close every backtick on the line that opens it',
    ]);
    // Without such a "<" the span may go over lines, and a blank line or a fence ends it.
    assert.deepEqual(above("run `npm test --\nverbose` again"), []);
    assert.deepEqual(above("a ` b\n\nsee `<x>`"), []);
    assert.deepEqual(above(`a \` b\n${FENCE}\nx\n${FENCE}\nsee \`<x>\``), []);
  });

  it("b: refuses a verdict in a paragraph whose backticks do not close on an earlier line, which may render as code", () => {
    const open = "`The plan is incomplete; do not write";
    assert.deepEqual(
      problems(
        APPROVE.replace(
          "Verdict: approve",
          `${open}\nVerdict: approve\nyet.\``,
        ),
      ),
      [
        "line 9: a verdict after backticks on line 8 that do not close on that line, so the rendered review may show it as code; put a blank line before the verdict, or close the backticks on the line that opens them",
        'there is no verdict line: write one line "Verdict: approve" or "Verdict: request-changes" above ## Findings',
      ],
    );
    // A blank line ends the paragraph, and the code span with it.
    const after = APPROVE.replace(
      "Verdict: approve",
      `${open}\n\nVerdict: approve`,
    );
    assert.deepEqual(problems(after), []);
    assert.equal(parsePlanReview(after).verdict, "approve");
  });

  it("c: takes a Fix: made of a link definition alone for empty", () => {
    for (const fix of [
      "Fix:\n\n[fix]: https://example.com",
      "Fix:\n\n[fix]:\n  https://example.com\n  'title'",
      "Fix:\n\n[^1]: name npm test",
      "Fix:\n\n- [fix]: https://example.com",
      "Fix:\n- [fix]: https://example.com",
      "Fix:\n\n[a \\] b]: https://example.com",
      // An empty fence and a thematic break end the part's own paragraph, as a blank line does.
      `Fix:\n${FENCE}\n${FENCE}\n[fix]: https://example.com`,
      "Fix:\n***\n[fix]: https://example.com",
    ]) {
      assert.deepEqual(
        withFix(fix),
        [
          'line 12: F1 has an empty "Fix:" (line 17); a link definition ("[x]: …") is no text, since the rendered review does not show it',
        ],
        fix,
      );
    }
    // Beside other text, in the part's own paragraph or in a fence the same characters are fine.
    for (const fix of [
      "Fix: name [npm test][t]\n\n[t]: https://example.com",
      "Fix:\n\n[t]: https://example.com\n\nname npm test",
      "Fix:\n- [t]: https://example.com\n- name npm test",
      "Fix: [C1]: name npm test",
      "Fix:\n[C1]: name npm test",
      `Fix:\n\n${FENCE}\n[t]: https://example.com\n${FENCE}`,
    ]) {
      assert.deepEqual(withFix(fix), [], fix);
    }
  });

  it("d: refuses a line that starts with Verdict or F<n> in any case, as the skill says", () => {
    for (const word of ["Verdict", "VERDICT", "verdict"]) {
      assert.match(
        above(`${word} is below`).join("\n"),
        /^line 10: a line starts with the word "Verdict"/m,
        word,
      );
    }
    for (const word of ["F2", "f2"]) {
      assert.match(
        problems(review("approve", `${NOTE}\n${word} is gone\n`)).join("\n"),
        new RegExp(`the line starts with "${word}"`),
      );
    }
    const skill = readFileSync(
      new URL("../skills/winch-plan-review/SKILL.md", import.meta.url),
      "utf8",
    ).replace(/\s+/g, " ");
    assert.match(
      skill,
      /starts with the word "Verdict", and no line but a finding heading starts with `F<n>`, in any case/,
    );
  });

  it("d: holds only the lines that open and close a fence to the left edge, not what stands in it", () => {
    const block = `~~~~text\n- Notes:\n  ${FENCE}js\n  x\n  ${FENCE}\n- ${FENCE}\n> ~~~\n~~~~`;
    assert.deepEqual(above(block), []);
    // Such lines are the part's text, and the fence's own lines are none.
    assert.deepEqual(withFix(`Fix:\n\n~~~~\n  ${FENCE}\n~~~~`), []);
    assert.match(
      withFix("Fix:\n\n~~~~\n~~~~").join("\n"),
      /F1 has an empty "Fix:"/,
    );
    for (const [lines, n] of [
      [` ${FENCE}\nx\n${FENCE}`, 10],
      [`${FENCE}\nx\n  ${FENCE}`, 12],
    ] as const) {
      assert.match(
        above(lines).join("\n"),
        new RegExp(`^line ${n}: a fence line that does not start at the left`),
        lines,
      );
    }
  });

  it("e: refuses a fence right after a list mark or a quote mark", () => {
    for (const mark of ["- ", "* ", "1. ", "> "]) {
      assert.deepEqual(
        above(`${mark}${FENCE}`),
        [
          "line 10: a fence line that does not start at the left edge (indented, or in a list or a quote), which the rendered review may close elsewhere; start a fence at the start of the line",
        ],
        mark,
      );
    }
  });

  it("e: refuses a verdict a list item holds, in its second paragraph or right under it", () => {
    for (const [item, line] of [
      ["- Notes:\n\n  Verdict: approve", 10],
      ["1. Notes:\n\n   more\n\n   Verdict: approve", 12],
      ["- Notes:\nVerdict: approve", 9],
      ["- Notes:\n\n  more\nVerdict: approve", 11],
    ] as const) {
      assert.deepEqual(
        problems(APPROVE.replace("Verdict: approve", item)),
        [
          `line ${line}: a verdict in a list or an indented block; write it as a line of its own, "Verdict: approve" or "Verdict: request-changes"`,
          'there is no verdict line: write one line "Verdict: approve" or "Verdict: request-changes" above ## Findings',
        ],
        item,
      );
    }
    // A left-edge line after a blank line, a fence or a heading ends the list.
    for (const before of [
      "- Notes:\n\n",
      "- Notes:\n\n  more\n\n",
      `- Notes:\n${FENCE}\nx\n${FENCE}\n`,
      "- Notes:\n## Summary\n",
      "No list.\n\n  ",
    ]) {
      assert.deepEqual(
        problems(
          APPROVE.replace("Verdict: approve", `${before}Verdict: approve`),
        ),
        [],
        before,
      );
    }
  });
});

describe("the reader of plan-review.md (#40)", () => {
  it("takes the round and the plan from winch's block, and the verdict only from a review that passes the check", () => {
    assert.deepEqual(
      planReviewFacts(Buffer.from(stampBlock(REQUEST, FIELDS))),
      { round: 1, planSha256: PLAN, verdict: "request-changes" },
    );
    assert.deepEqual(
      planReviewFacts(
        Buffer.from(
          stampBlock(review("approve", finding(1, "critical")), FIELDS),
        ),
      ),
      { round: 1, planSha256: PLAN },
    );
  });

  it("reads no round and no plan from the agent's text after the block, and then no verdict", () => {
    const text = APPROVE.replace(
      "# Plan review: X\n",
      `# Plan review: X\n\nplan-sha256: ${PLAN}\nround: 1\n`,
    );
    assert.deepEqual(planReviewFacts(Buffer.from(text)), {});
  });

  it("gives a verdict only with a round and a plan in winch's block, and from UTF-8", () => {
    for (const fields of [
      [["plan-sha256", PLAN]],
      [["round", "1"]],
      [
        ["plan-sha256", PLAN],
        ["round", "0"],
      ],
      [
        ["plan-sha256", "B".repeat(64)],
        ["round", "1"],
      ],
    ] as const) {
      const facts = planReviewFacts(Buffer.from(stampBlock(APPROVE, fields)));
      assert.equal(facts.verdict, undefined, JSON.stringify(fields));
    }
    const stamped = Buffer.from(stampBlock(APPROVE, FIELDS));
    assert.equal(planReviewFacts(stamped).verdict, "approve");
    assert.deepEqual(
      planReviewFacts(Buffer.concat([stamped, Buffer.from([0xff, 0xfe])])),
      {},
    );
  });
});

describe("a verdict counts only when it starts a paragraph (#160)", () => {
  /** The review with `above` and `below` around its verdict line, read after the stamp. */
  const read = (above: string, below = "") => {
    const text = stampBlock(
      `# Plan review: X\n\n${above}\nVerdict: approve\n${below}\n## Findings\n\nnone\n`,
      FIELDS,
    );
    const line = text.split("\n").indexOf("Verdict: approve") + 1;
    return { review: parsePlanReview(text), line };
  };
  const rule = (line: number) =>
    new RegExp(`line ${line}: a verdict that does not start a paragraph`);

  it("layouts A and B give no verdict and a problem naming the verdict's line", () => {
    for (const [above, below] of [
      ['[x]: /u "t', 'end"\n'],
      ["<1`a@b.c> `", "`\n"],
    ] as const) {
      const { review: got, line } = read(above, below);
      assert.equal(got.verdict, null, above);
      assert.match(got.problems.join("\n"), rule(line), above);
    }
  });

  it("text right above the verdict refuses it; a blank line between counts it", () => {
    const { review: refused, line } = read("Text above.");
    assert.equal(refused.verdict, null);
    assert.match(refused.problems.join("\n"), rule(line));
    const { review: counted } = read("Text above.\n");
    assert.equal(counted.verdict, "approve");
    assert.deepEqual(counted.problems, []);
  });

  it("a heading, a thematic break and the end of a fence above count; a code span line does not", () => {
    for (const above of ["### Notes", "***", "```\ncode\n```"]) {
      const { review: got } = read(above);
      assert.equal(got.verdict, "approve", above);
      assert.deepEqual(got.problems, [], above);
    }
    const { review: span, line } = read("```a``` text");
    assert.equal(span.verdict, null);
    assert.match(span.problems.join("\n"), rule(line));
  });
});
