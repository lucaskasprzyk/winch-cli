import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { renderMarkdown, shownText } from "../src/content/markdown.ts";
import type { CommentContent } from "../src/content/model.ts";
import type { Attempt } from "../src/metrics.ts";
import { summarizeItem, summaryContent } from "../src/metrics-report.ts";
import { eventComment } from "../src/tracker/contract.ts";
import { type DocumentNode, renderDocument } from "./helpers/memory-tracker.ts";

// Strings that mean something in Markdown or HTML. Each must reach the reader as written.
const HOSTILE_LINES = [
  // The three lines of the reproduction in the review of #13, finding 1.
  '[winch-state]: # "hidden"',
  "function f() {\n  return 1;\n}",
  "a < b and a literal &lt; and &amp;",
  "- not a list item",
  "+ not a list item",
  "1. not an ordered list",
  "2) not an ordered list",
  "    not a code block",
  "\tnot a code block",
  "---",
  "===",
  "> not a quote",
  "# not a heading",
  "| not | a table |",
  "```not a fence",
  "~~not struck~~",
  "*not emphasis* and _not emphasis_",
  "![not an image](https://example.com/x.png)",
  "<https://example.com> and <b>not bold</b> and <!-- not hidden -->",
  "[^1] and [x][y] and [z](https://example.com)",
  "https://example.com/a_b#c&d and WWW.example.com/x_y and a_b@example.com",
  "$not math$",
  "ends in a backslash \\",
  "two\n\nparagraphs\r\nwith CR LF\rand CR",
  // GitHub turns these into mentions, which notify, and into a mail link (review of #16,
  // finding 2).
  "@octocat at the start",
  "see @param name, the @Override method and @acme/reviewers",
  "mail a_b@example.com or \\@escaped",
  // Unicode white space before text (review of #16, finding 4).
  "\u00a0no-break space first",
  "\u3000ideographic space first",
  "\fform feed first",
];

const STATE: CommentContent = {
  title: "Run state",
  fields: [
    { name: "Step", value: "phase 2 of 3" },
    { name: "Check", value: "`if (a < b) return;`" },
    { name: "Note", value: "two\nlines <!-- not hidden -->" },
    { name: "@reviewer", value: "@octocat, a_b@example.com" },
    { name: "\u00a0Step", value: "no-break space first" },
    { name: "\u3000Step", value: "ideographic space first" },
    { name: "\fStep", value: "form feed first" },
  ],
  sections: [
    { heading: "Evidence", lines: HOSTILE_LINES },
    { heading: "Open questions", lines: [] },
    {
      heading: 'Raw <b>output</b> & "more" by @octocat\nsecond line',
      lines: ["inside"],
      collapsed: true,
    },
    {
      heading: "Who",
      lines: [],
      table: {
        columns: ["@owner", "Cell"],
        rows: [["@octocat", "a | b and a_b@example.com"]],
      },
    },
  ],
};

// One attempt whose cell text holds a `|`, a backtick, a `<` and a line break.
const HOSTILE_ATTEMPT: Attempt = {
  attemptId: "h1",
  item: "#9",
  startMissing: false,
  step: "plan",
  phase: null,
  commit: null,
  skillVersion: null,
  setupVersion: null,
  profile: "default",
  model: "claude-opus-5-5",
  effort: null,
  place: "local",
  round: null,
  startedAt: "2026-12-01T09:00:00.000Z",
  endedAt: "2026-12-01T09:00:30.000Z",
  tokens: null,
  costUsd: null,
  costSource: "unknown",
  outcome: "failed",
  failureCause: "exit 1 | `rm -rf <dir>`\nsecond line",
};

function hostileSummary(): CommentContent {
  return summaryContent(summarizeItem([HOSTILE_ATTEMPT], "#9"));
}

describe("Markdown bodies", () => {
  it("render the state, the events and a metrics summary as stored", () => {
    const rendered = [
      renderMarkdown(STATE),
      renderMarkdown(
        eventComment({
          kind: "plan",
          title: "Plan changed",
          fields: [{ name: "Phases", value: "3" }],
          sections: [],
        }),
      ),
      renderMarkdown(
        eventComment({
          kind: "run-stopped",
          title: "Budget reached",
          fields: [],
          sections: [{ heading: "Next", lines: ["raise limits.budget-usd"] }],
        }),
      ),
      renderMarkdown(hostileSummary()),
    ].join("---\n");
    const expected = readFileSync(
      new URL("fixtures/comments.expected.txt", import.meta.url),
      "utf8",
    );
    assert.equal(rendered, expected);
  });

  // Undoing what the renderer adds gives back every string, so nothing was dropped or
  // changed; the stored text above shows that what it adds is escapes only.
  it("keeps every character of every string", () => {
    const body = renderMarkdown({
      title: "t",
      fields: [],
      sections: [{ heading: "h", lines: HOSTILE_LINES }],
    });
    const items = body
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .map((line) => unescapeMarkdown(line.slice(2)));
    assert.deepEqual(
      items,
      HOSTILE_LINES.map((line) => line.replace(/\r\n|\r/g, "\n")),
    );
  });

  it("leaves no special character unescaped", () => {
    const body = renderMarkdown({
      title: HOSTILE_LINES.join(" "),
      fields: HOSTILE_LINES.map((line) => ({ name: line, value: line })),
      sections: [
        {
          heading: "h",
          lines: HOSTILE_LINES,
          table: {
            columns: ["a"],
            rows: HOSTILE_LINES.map((line) => [line]),
          },
        },
      ],
    });
    const own = body
      // The renderer's own markup: list markers, bold field names, table rules and pipes,
      // headings, line breaks and character references.
      .replace(/^(### |#### |- \*\*|- |\| )/gm, "")
      .replace(/:\*\* /g, " ")
      .replace(/ \| /g, " ")
      .replace(/ \|$/gm, "")
      .replace(/^(---)( \| ---)*$/gm, "")
      .replace(/<br>|&#\d+;/g, " ")
      .replace(/<span>[@$]<\/span>/g, " ")
      .replace(/\\[\\`*_~[\]!<>&#|:\-+=.)]/g, "");
    assert.doesNotMatch(own, /[\\`*_~[\]!<>&#|$:@]|www\./i);
  });

  // Review of #16, small points: GitHub's math takes text between dollar signs even when they
  // are escaped (`use \$x\$ here` became math on the render endpoint); with an element around
  // each `$` it stays text.
  it("writes every $ as an element, in Markdown text and in a summary", () => {
    const body = renderMarkdown({
      title: "use $x$ here",
      fields: [{ name: "$(CC)", value: "$(CC)$(CFLAGS) failed" }],
      sections: [
        { heading: "$a$ in a summary", lines: ["$0.42"], collapsed: true },
        {
          heading: "a $b$ heading",
          lines: [],
          table: { columns: ["$c$"], rows: [["$d$"]] },
        },
      ],
    });
    assert.doesNotMatch(body.replaceAll("<span>$</span>", ""), /\$/);
    assert.ok(
      body.includes(
        "<summary><span>$</span>a<span>$</span> in a summary</summary>",
      ),
      body,
    );
    assert.ok(
      body.includes("### use <span>$</span>x<span>$</span> here\n"),
      body,
    );
  });

  // Review of #16, finding 4: `**` followed by white space does not open the bold.
  it("keeps the bold of a field name that starts with any Unicode white space", () => {
    const spaces = Array.from({ length: 0x3001 }, (_, code) =>
      String.fromCodePoint(code),
    ).filter((char) => /^[\p{Zs}\t\f]$/u.test(char));
    assert.equal(spaces.length, 19);
    for (const space of spaces) {
      const body = renderMarkdown({
        title: "t",
        fields: [{ name: `${space}Step`, value: "1" }],
        sections: [],
      });
      const code = space.codePointAt(0);
      assert.ok(
        body.includes(`\n- **&#${code};Step:** 1\n`),
        `U+${code?.toString(16).padStart(4, "0")}: ${JSON.stringify(body)}`,
      );
    }
  });
});

// Review of #16, finding 5: a row the table cannot show is refused, whatever the columns.
describe("tables in both renderers", () => {
  const withTable = (columns: string[], rows: string[][]): CommentContent => ({
    title: "t",
    fields: [],
    sections: [{ heading: "h", lines: [], table: { columns, rows } }],
  });
  const renderers: Array<[string, (content: CommentContent) => unknown]> = [
    ["Markdown", renderMarkdown],
    ["document", renderDocument],
  ];
  for (const [name, render] of renderers) {
    it(`${name}: refuses a row with more cells than columns`, () => {
      assert.throws(
        () => render(withTable(["a", "b"], [["1", "2", "3"]])),
        /table row 1 has 3 cells for 2 columns/,
      );
    });

    it(`${name}: refuses a row with fewer cells than columns`, () => {
      assert.throws(
        () => render(withTable(["a", "b"], [["1", "2"], ["1"]])),
        /table row 2 has 1 cells for 2 columns/,
      );
    });

    it(`${name}: refuses a row in a table with no columns, rather than drop it`, () => {
      assert.throws(
        () => render(withTable([], [["hidden"]])),
        /table row 1 has 1 cells for 0 columns/,
      );
    });
  }

  it("render a table with no columns and no rows as nothing", () => {
    assert.equal(renderMarkdown(withTable([], [])), "### t\n\n#### h\n");
    assert.deepEqual(
      renderDocument(withTable([], [])).content?.map((node) => node.type),
      ["heading", "heading"],
    );
  });
});

describe("document bodies (the Jira-like stand-in)", () => {
  it("render the metrics summary with its table in a collapsed block, every string as text", () => {
    const doc = renderDocument(hostileSummary());
    const [heading, fields, expand, ...rest] = doc.content ?? [];
    assert.equal(rest.length, 0);
    assert.deepEqual(heading, {
      type: "heading",
      attrs: { level: 3 },
      content: [{ type: "text", text: "Metrics for #9" }],
    });
    assert.equal(fields?.type, "bulletList");
    assert.equal(expand?.type, "expand");
    assert.deepEqual(expand?.attrs, { title: "1 attempt" });
    const table = expand?.content?.[0];
    assert.equal(table?.type, "table");
    const [header, row] = table?.content ?? [];
    assert.deepEqual(
      header?.content?.map((cell) => [cell.type, textOf(cell)]).slice(0, 2),
      [
        ["tableHeader", "Attempt"],
        ["tableHeader", "Step"],
      ],
    );
    const outcome = row?.content?.at(-1);
    assert.equal(outcome?.type, "tableCell");
    assert.deepEqual(outcome?.content, [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "failed: exit 1 | `rm -rf <dir>`" },
          { type: "hardBreak" },
          { type: "text", text: "second line" },
        ],
      },
    ]);
  });

  it("carry no attribute the content did not ask for", () => {
    const allowed: Record<string, string[]> = {
      doc: ["version"],
      heading: ["level"],
      expand: ["title"],
    };
    const walk = (node: DocumentNode): void => {
      assert.deepEqual(
        Object.keys(node.attrs ?? {}),
        allowed[node.type] ?? [],
        `attributes of ${node.type}`,
      );
      for (const child of node.content ?? []) walk(child);
    };
    walk(renderDocument(STATE));
    walk(renderDocument(hostileSummary()));
  });
});

describe("shownText", () => {
  it("reads a <br> as a space, so that the texts around it stay two", () => {
    assert.equal(
      shownText("| /usr/lib/x<br>/opt/y |"),
      "| /usr/lib/x /opt/y |",
    );
  });

  it("leaves a backslash in a summary, which is HTML, and takes one before punctuation elsewhere", () => {
    const body = renderMarkdown({
      title: "a\\-b",
      fields: [],
      sections: [{ heading: "c\\-d", collapsed: true, lines: ["e\\-f"] }],
    });
    const shown = shownText(body);
    for (const text of ["a\\-b", "<summary>c\\-d</summary>", "e\\-f"]) {
      assert.ok(shown.includes(text), shown);
    }
  });
});

function unescapeMarkdown(text: string): string {
  return text
    .replace(/<br>/g, "\n")
    .replace(/<span>@<\/span>/g, "@")
    .replace(/<span>\$<\/span>/g, () => "$")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

function textOf(node: DocumentNode): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  return (node.content ?? []).map(textOf).join("");
}
