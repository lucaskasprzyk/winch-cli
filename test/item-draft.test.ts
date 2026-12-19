import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stampBlock } from "../src/block.ts";
import { descriptionFields } from "../src/fields.ts";
import {
  type DraftContext,
  type ItemDraft,
  readItemDraft,
} from "../src/item-draft.ts";
import type { Part, Question } from "../src/proposal.ts";
import { fieldProblems } from "../src/take.ts";
import {
  firstDifference,
  type Given,
  isDroppedCode,
  MadeUp,
  numbered,
  rendered,
  UNDERLINED_MARKS,
  wordsOf,
} from "./helpers/github-page.ts";

// The reader of an item draft (#110). VALID is the valid item of the issue, as it stands there.

const VALID = `# Item: Download the monthly report as CSV

## Coverage
- Choice: 2026-12-12-3-choice.md
- D1: settled, recommendation — this item
- D2: settled, recommendation — this item
- Q1: assumption, choice — this item — quote: "do not wait, commas it is"
- H1: settled, choice — this item — quote: "only managers see the button"

## Issue

### What
A button on the report page downloads the rows shown, filters applied, as one CSV file named after the month. Only
managers see it. Assumption: the accounting program reads commas.

### Done when
- The file holds the rows the page shows — check: \`npm test\`, a case with a filter
- A user who is no manager sees no button — check: \`npm test\`, a case for each role

### Spec / context reference
\`src/report.js\` builds the rows, \`src/page.js\` shows them.

### Out of scope
PDF, and sending the report by mail.
`;

const DESCRIPTION = VALID.slice(VALID.indexOf("### What")).trimEnd();

const ITEM: ItemDraft = {
  kind: "item",
  title: "Download the monthly report as CSV",
  description: DESCRIPTION,
  coverage: [
    {
      id: "D1",
      state: "settled",
      mode: "recommendation",
      place: "this item",
      quote: null,
    },
    {
      id: "D2",
      state: "settled",
      mode: "recommendation",
      place: "this item",
      quote: null,
    },
    {
      id: "Q1",
      state: "assumption",
      mode: "choice",
      place: "this item",
      quote: "do not wait, commas it is",
    },
    {
      id: "H1",
      state: "settled",
      mode: "choice",
      place: "this item",
      quote: "only managers see the button",
    },
  ],
};

function part(id: string, decisions: string[], questions: Question[]): Part {
  const option = {
    simplest: false,
    text: "x",
    effect: "x",
    cost: "x",
    lacks: "x",
  };
  return {
    id,
    title: "x",
    diagnosis: "x",
    notMeasured: [],
    options: [
      { ...option, letter: "A", simplest: true },
      { ...option, letter: "B" },
    ],
    against: "x",
    recommendation: { letter: "A", because: "x", exit: "one-item" },
    decisions: decisions.map((decision) => ({ id: decision, text: "x" })),
    questions,
    message: null,
  };
}

const CONTEXT: DraftContext = {
  proposal: {
    title: "The monthly report",
    parts: [
      part(
        "P1",
        ["D1", "D2"],
        [{ id: "Q1", to: "source", text: "x", assume: "commas" }],
      ),
      part("P2", ["D3"], [{ id: "Q2", to: "person", text: "x" }]),
    ],
  },
  choice: {
    file: "2026-12-12-3-choice.md",
    part: "P1",
    option: "A",
    words: "only managers see the button; do not wait, commas it is",
  },
  tracker: {
    tool: "github",
    signals: {
      ready: { label: "winch:ready" },
      run: { label: "winch:run" },
      "needs-human": { label: "winch:needs-human" },
    },
    allowed: [],
    requiredFields: [
      "What",
      "Done when",
      "Spec / context reference",
      "Out of scope",
    ],
    criteriaField: "Done when",
    kept: {},
  },
  topic: {
    folder: ".winch/topics",
    files: ["2026-12-12-1-source.md", "2026-12-12-3-choice.md"],
  },
  paths: { clone: ["/home/al/dev/app"], home: ["/home/al"] },
};

/** CONTEXT with another choice. */
function chosen(choice: Partial<DraftContext["choice"]>): DraftContext {
  return { ...CONTEXT, choice: { ...CONTEXT.choice, ...choice } };
}

function read(text: string, context = CONTEXT) {
  return readItemDraft(Buffer.from(text), context);
}

/** VALID with `from`, which stands in it once, replaced by `to`. */
function edit(from: string, to: string, text = VALID): string {
  assert.equal(text.split(from).length, 2, `${from} stands once`);
  return text.replace(from, () => to);
}

/** The number of the one line of `text` that starts with `start`. */
function lineOf(start: string, text: string): number {
  const at = text
    .split("\n")
    .flatMap((line, index) => (line.startsWith(start) ? [index + 1] : []));
  assert.equal(at.length, 1, `one line starts with ${start}`);
  return at[0] ?? 0;
}

const D1 = "- D1: settled, recommendation — this item";
const D2 = "- D2: settled, recommendation — this item";
const Q1 =
  '- Q1: assumption, choice — this item — quote: "do not wait, commas it is"';
const H1 =
  '- H1: settled, choice — this item — quote: "only managers see the button"';

describe("a valid item draft (#110)", () => {
  it("gives the title, the coverage and the description", () => {
    assert.deepEqual(read(VALID), { draft: ITEM, problems: [] });
    assert.ok(DESCRIPTION.startsWith("### What\n"));
  });

  it("gives a description the take finds nothing wrong with", () => {
    const { draft } = read(VALID);
    assert.ok(draft?.kind === "item");
    assert.deepEqual(fieldProblems(draft.description, CONTEXT.tracker), []);
  });

  it("gives the same with \\r\\n and with winch's block at its start", () => {
    const block = stampBlock(VALID, [["attempt", "1"]]);
    for (const text of [
      VALID.replaceAll("\n", "\r\n"),
      block,
      block.replaceAll("\n", "\r\n"),
      VALID.trimEnd(),
      `${VALID}\n \n`,
    ]) {
      assert.deepEqual(read(text), { draft: ITEM, problems: [] });
    }
  });

  it("ends each line of the description with \\n", () => {
    const { draft } = read(edit("as one CSV", "as one\rCSV"));
    assert.ok(draft?.kind === "item");
    assert.equal(
      draft.description,
      DESCRIPTION.replace("as one CSV", "as one\nCSV"),
    );
  });

  it("takes each shape of the table", () => {
    const words = 'drop it — quote: now, say "no", or later';
    for (const [line, id, choice, covered] of [
      [
        "- D1: assumption, recommendation — P2",
        "D1",
        {},
        ["assumption", "recommendation", "P2", null],
      ],
      [
        '- D1: settled, choice — out of scope: too early — quote: "or later"',
        "D1",
        { words },
        ["settled", "choice", "out of scope: too early", "or later"],
      ],
      [
        '- D1: assumption, choice — this item — quote: "say "no""',
        "D1",
        { words },
        ["assumption", "choice", "this item", 'say "no"'],
      ],
      [
        '- Q1: settled, choice — P2 — quote: "now"',
        "Q1",
        { words },
        ["settled", "choice", "P2", "now"],
      ],
      [
        "- Q1: open — out of scope: the client decides later",
        "Q1",
        {},
        ["open", null, "out of scope: the client decides later", null],
      ],
      ["- Q1: open — P2", "Q1", {}, ["open", null, "P2", null]],
      [
        '- D1: settled, choice — out of scope: see — quote: "no" — quote: "or later"',
        "D1",
        { words },
        ["settled", "choice", 'out of scope: see — quote: "no"', "or later"],
      ],
      [
        '- D1: rejected — quote: "drop it"',
        "D1",
        { words },
        ["rejected", null, null, "drop it"],
      ],
      ["- D1: rejected", "D1", { option: "B" }, ["rejected", null, null, null]],
    ] as const) {
      // The lines beside the one looked at have to fit its choice too.
      const b = "option" in choice;
      const lines: Record<string, string> = {
        D1: b ? "- D1: rejected" : D1,
        D2: b ? "- D2: rejected" : D2,
        Q1: "- Q1: open — P2",
        [id]: line,
      };
      const text = edit(
        `${D1}\n${D2}\n${Q1}\n${H1}\n`,
        `${lines.D1}\n${lines.D2}\n${lines.Q1}\n`,
      );
      const { draft, problems } = read(text, chosen(choice));
      assert.deepEqual(problems, [], line);
      assert.ok(draft?.kind === "item");
      const [state, mode, place, quote] = covered;
      assert.deepEqual(
        draft.coverage.find((one) => one.id === id),
        { id, state, mode, place, quote },
      );
    }
  });

  it("takes a quote over a line break of the words, and gives it as written", () => {
    for (const end of ["\n", "\r\n", "  \n\t"]) {
      const words = `only managers see${end}the button; do not wait, commas it is`;
      assert.deepEqual(read(VALID, chosen({ words })).draft, ITEM);
      const quote = "only managers  see the button";
      const text = edit("only managers see the button", quote);
      const { draft } = read(text, chosen({ words }));
      assert.ok(draft?.kind === "item");
      assert.equal(draft.coverage.at(-1)?.quote, quote);
    }
  });

  it("takes a rejected decision and refuses a recommended one when another option was chosen", () => {
    const b = chosen({ option: "B" });
    const rejected = edit(D2, "- D2: rejected", edit(D1, "- D1: rejected"));
    assert.deepEqual(read(rejected, b).problems, []);
    const text = edit(D2, "- D2: rejected");
    assert.deepEqual(read(text, b).problems, [
      `line ${lineOf("- D1", text)}: D1 is taken as recommended, but option B was chosen, not A`,
    ]);
  });

  it("reads the part that was chosen", () => {
    const text = edit(
      `${D1}\n${D2}\n${Q1}`,
      "- D3: settled, recommendation — this item\n- Q2: open — P1",
    );
    const { draft } = read(text, chosen({ part: "P2" }));
    assert.ok(draft?.kind === "item");
    assert.deepEqual(
      draft.coverage.map(({ id }) => id),
      ["D3", "Q2", "H1"],
    );
  });

  it("reads text of every kind in a field as the take does", () => {
    const text = [
      "#### A smaller heading",
      "---",
      "In C# and",
      "``` sh",
      "# a comment",
      "## Issue",
      "### Notes",
      "npm test",
      "```",
      "- a",
      "---",
      "- ```a``` stands in a line",
      "~~~",
      "- ```",
      "  ```",
      "~~~",
      "<!-- a comment of one line -->",
    ].join("\n");
    const { draft, problems } = read(edit("PDF, and", `${text}\nPDF, and`));
    assert.deepEqual(problems, []);
    assert.ok(draft?.kind === "item" && draft.description.includes(text));
  });

  it("takes a decision of the words as an assumption", () => {
    const text = edit("- H1: settled", "- H1: assumption");
    const { draft } = read(text);
    assert.ok(draft?.kind === "item");
    assert.equal(draft.coverage.at(-1)?.state, "assumption");
  });

  it("takes a criteria field the setup does not list as required", () => {
    const requiredFields = ["What", "Spec / context reference", "Out of scope"];
    const tracker = { ...CONTEXT.tracker, requiredFields };
    assert.deepEqual(read(VALID, { ...CONTEXT, tracker }), {
      draft: ITEM,
      problems: [],
    });
  });

  it("takes a comment on a line of its own above a rule", () => {
    for (const comment of [
      "<!-- a -->",
      "<!--\na\n-->",
      "<!--\na -->",
      "<!-- a -->- b",
      " <!-- a -->",
      "<!-- a --> <!-- b -->",
    ]) {
      assert.deepEqual(read(`${VALID}${comment}\n---\n`).problems, []);
    }
  });

  it("takes ordinary text that holds the name of a topic file in another name", () => {
    const files = ["report.js", "notes.md", "page.md"];
    const context = { ...CONTEXT, topic: { folder: "topics", files } };
    const text =
      "`src/report.js`, release-notes.md, my_notes.md, a.notes.md, _page.md, src/_page.md, notes.md.bak, notes.mdx, src%2Fnotes.md, ../topics, ./topics-list.js and ../notes.md";
    assert.deepEqual(read(`${VALID}${text}\n`, context).problems, []);
  });

  it("takes ordinary text for a file without an ending and a folder of one name", () => {
    const topic = { folder: "topics", files: ["spec", "report"] };
    const text =
      "The report page, the spec of it, spec/api.md, ../spec, src/spec, ./spec.md, src/topics/index.js, hot-topics/a, _topics/a.js";
    assert.deepEqual(
      read(`${VALID}${text}\n`, { ...CONTEXT, topic }).problems,
      [],
    );
  });

  it("reads criteria over more than one line, and a field the setup writes in another case", () => {
    const text = edit(
      "### Done when\n",
      "### done  When ##\n- [ ] The file\n  opens — check:\n  by hand\n1. It is named\n```\na — check: b\n```\n",
    );
    assert.deepEqual(read(text).problems, []);
  });

  for (const [kind, text, lines] of [
    [
      "question",
      "# Stop: question\n\n- Question: who pays?\n- Question:  until when? \n",
      ["who pays?", "until when?"],
    ],
    [
      "spec",
      "# Stop: spec\n- Shared decision: the format of every export\n",
      ["the format of every export"],
    ],
    [
      "split",
      "# Stop: split\n- Result: a button\n\n- Result: a mail\n",
      ["a button", "a mail"],
    ],
  ] as const) {
    it(`reads the stop "${kind}" with its lines`, () => {
      const draft = { kind: "stop", stop: kind, lines };
      assert.deepEqual(read(text), { draft, problems: [] });
      const stamped = stampBlock(text, [["attempt", "1"]]);
      assert.deepEqual(read(stamped), { draft, problems: [] });
    });
  }
});

const TITLE =
  'the file starts neither with "# Item: <title>" nor with "# Stop: question", "# Stop: spec" or "# Stop: split"';
const LEVEL = 'a heading of level 1 or 2 in "## Issue"';
const BLANK = (line: string) =>
  `"${line}" is read as the opening of a code block, but has a blank before it: start the block at the left edge`;
const LIST = (line: string) =>
  `"${line}" opens a code block on the line of a list item: start the block on a line of its own`;
/** The line of the last field, below which a case adds its text. */
const LAST = "PDF, and sending the report by mail.\n";
const FIRST_CRITERION =
  "- The file holds the rows the page shows — check: `npm test`, a case with a filter";

/**
 * Each case changes one thing in VALID and names every problem that follows, each with the
 * start of the line it stands on.
 */
const REFUSED: [
  name: string,
  text: string,
  problems: [string, string][],
  context?: DraftContext,
][] = [
  ["a title of another kind", edit("# Item:", "# Task:"), [["# Task", TITLE]]],
  [
    "a title without text",
    edit("# Item: Download the monthly report as CSV", "# Item: "),
    [["# Item", TITLE]],
  ],
  ["a title after a blank", edit("# Item:", " # Item:"), [[" # Item", TITLE]]],
  [
    "a title that ends with a lone carriage return",
    edit("report as CSV\n", "report as CSV\r \n"),
    [["# Item", TITLE]],
  ],
  [
    "a stop of no known kind, without judging its lines",
    "# Stop: later\n- Question: a\n",
    [["# Stop", TITLE]],
  ],
  [
    "text under the title",
    edit("\n## Coverage", "Some text.\n\n## Coverage"),
    [["Some text.", 'not a line of "# Item: <title>": "Some text."']],
  ],
  [
    "a missing coverage",
    VALID.replace(/## Coverage[\s\S]*?(?=## Issue)/, ""),
    [["# Item", 'section "Coverage" is missing']],
  ],
  [
    "a missing issue",
    VALID.slice(0, VALID.indexOf("## Issue")),
    [["# Item", 'section "Issue" is missing']],
  ],
  [
    "a missing issue, reading the last line above it",
    edit(`${H1}\n`, "").slice(0, edit(`${H1}\n`, "").indexOf("\n\n## Issue")),
    [["# Item", 'section "Issue" is missing']],
  ],
  [
    "a coverage that stands twice",
    edit("## Issue", "## Coverage \n\n## Issue").replace(
      "## Coverage \n",
      "## Coverage\n",
    ),
    [["@second ## Coverage", 'section "Coverage" stands twice']],
  ],
  [
    "a coverage that stands again below the issue",
    `${VALID}## Coverage\n- D1: rejected\n`,
    [["@second ## Coverage", 'section "Coverage" stands twice']],
  ],
  [
    "an issue that stands twice",
    `${VALID}## Issue\n# a\n`,
    [["@second ## Issue", 'section "Issue" stands twice']],
  ],
  [
    "sections out of order, reading both",
    `# Item: a\n\n## Issue\n${DESCRIPTION}\n\n## Coverage\n- Choice: 2026-12-12-3-choice.md\n${D1}\n${Q1}\n`,
    [
      ["## Coverage", 'section "Coverage" is out of order'],
      ["## Coverage", "D2 has no line in the coverage"],
    ],
  ],
  [
    "an unknown heading above the issue, without judging its lines",
    edit("## Issue", "## Notes\nSome text.\n\n## Issue"),
    [["## Notes", 'unknown heading "## Notes"']],
  ],
  [
    "an unknown heading of level 3 above the issue",
    edit("## Issue", "### Notes\n\n## Issue"),
    [["### Notes", 'unknown heading "### Notes"']],
  ],
  [
    "a heading of a section with a blank at its end",
    edit("## Coverage", "## Coverage "),
    [
      ["# Item", 'section "Coverage" is missing'],
      ["## Coverage", 'unknown heading "## Coverage "'],
    ],
  ],
  [
    "a line of no shape in the coverage",
    edit(D1, `Some text.\n${D1}`),
    [["Some text.", 'not a line of "## Coverage": "Some text."']],
  ],
  [
    "a code block in the coverage, reading the lines in it",
    edit(`${D1}\n`, `~~~\n${D1}\n`),
    [["~~~", 'not a line of "## Coverage": "~~~"']],
  ],
  [
    "a smaller heading in the coverage",
    edit(D1, `#### a\n${D1}`),
    [["####", 'not a line of "## Coverage": "#### a"']],
  ],
  [
    "a line that ends with a lone carriage return in the coverage",
    edit(`${D1}\n`, `${D1}\r \n`),
    [["- D1", `not a line of "## Coverage": "${D1}\r"`]],
  ],
  [
    "a choice of another name",
    edit(
      "- Choice: 2026-12-12-3-choice.md",
      "- Choice: 2026-12-12-2-choice.md",
    ),
    [
      [
        "- Choice",
        "the coverage names the choice 2026-12-12-2-choice.md, but the choice is 2026-12-12-3-choice.md",
      ],
    ],
  ],
  [
    "a coverage without its choice",
    edit("- Choice: 2026-12-12-3-choice.md\n", ""),
    [
      [
        "- D1",
        'the coverage does not start with "- Choice: <file name of the choice>"',
      ],
    ],
  ],
  [
    "a choice without a name",
    edit("- Choice: 2026-12-12-3-choice.md", "- Choice: "),
    [
      [
        "- Choice",
        'the coverage does not start with "- Choice: <file name of the choice>"',
      ],
    ],
  ],
  [
    "a choice after a blank",
    edit("- Choice:", " - Choice:"),
    [
      [
        " - Choice",
        'the coverage does not start with "- Choice: <file name of the choice>"',
      ],
      [
        " - Choice",
        'not a line of "## Coverage": " - Choice: 2026-12-12-3-choice.md"',
      ],
    ],
  ],
  [
    "a choice that ends with a lone carriage return",
    edit("3-choice.md\n", "3-choice.md\r \n"),
    [
      [
        "- Choice",
        'the coverage does not start with "- Choice: <file name of the choice>"',
      ],
    ],
  ],
  [
    "a second choice",
    edit(D1, `${D1}\n- Choice: 2026-12-12-3-choice.md`),
    [
      [
        "@second - Choice",
        'not a line of "## Coverage": "- Choice: 2026-12-12-3-choice.md"',
      ],
    ],
  ],
  [
    "a decision without a line",
    edit(`${D2}\n`, ""),
    [["## Coverage", "D2 has no line in the coverage"]],
  ],
  [
    "a line of a decision after a blank",
    edit(D2, ` ${D2}`),
    [
      ["## Coverage", "D2 has no line in the coverage"],
      [" - D2", `not a line of "## Coverage": " ${D2}"`],
    ],
  ],
  [
    "a question without a line",
    edit(`${Q1}\n`, ""),
    [["## Coverage", "Q1 has no line in the coverage"]],
  ],
  [
    "a second line of one decision",
    edit(D2, `${D2}\n${D2}`),
    [["@second - D2", "D2 has a second line"]],
  ],
  [
    "a decision of another part",
    edit(D2, `${D2}\n- D3: settled, recommendation — this item`),
    [["- D3", "D3 is not in P1 of the proposal"]],
  ],
  [
    "a decision from the words that skips a number",
    edit("- H1:", "- H2:"),
    [["- H2", "expected H1, got H2"]],
  ],
  [
    "a second H1",
    edit(H1, `${H1}\n${H1}`),
    [["@second - H1", "expected H2, got H1"]],
  ],
  [
    "a decision that is still proposed",
    edit(D1, "- D1: proposed, recommendation — this item"),
    [["- D1", "D1 is still proposed: the choice settles or rejects it"]],
  ],
  [
    "a decision that is proposed and nothing else",
    edit(D1, "- D1: proposed"),
    [["- D1", "D1 is still proposed: the choice settles or rejects it"]],
  ],
  [
    "an open question in this item",
    edit(Q1, "- Q1: open — this item"),
    [
      [
        "- Q1",
        "Q1 is open and stands in this item: a person has to answer it first",
      ],
    ],
  ],
  [
    "a decision taken as recommended when another option was chosen",
    edit(D1, "- D1: rejected"),
    [["- D2", "D2 is taken as recommended, but option B was chosen, not A"]],
    chosen({ option: "B" }),
  ],
  [
    "an assumption taken as recommended when another option was chosen",
    edit(
      D2,
      "- D2: rejected",
      edit(D1, "- D1: assumption, recommendation — P2"),
    ),
    [["- D1", "D1 is taken as recommended, but option B was chosen, not A"]],
    chosen({ option: "B" }),
  ],
  [
    "a rejected decision without a quote when the recommended option was chosen",
    edit(D1, "- D1: rejected"),
    [
      [
        "- D1",
        "D1 is rejected without a quote, but the recommended option was chosen",
      ],
    ],
  ],
  [
    "a line without its quote",
    edit(Q1, "- Q1: assumption, choice — this item"),
    [["- Q1", "Q1 gives no quote"]],
  ],
  [
    "an empty quote",
    edit('"do not wait, commas it is"', '""'),
    [["- Q1", "Q1 gives no quote"]],
  ],
  [
    "a quote of one blank",
    edit('"do not wait, commas it is"', '" "'),
    [["- Q1", "Q1 gives no quote"]],
  ],
  [
    "a quote without its marks",
    edit('"do not wait, commas it is"', "do not wait, commas it is"),
    [["- Q1", "Q1 gives no quote"]],
  ],
  [
    "text before a quote",
    edit('"do not wait, commas it is"', 'he said "do not wait, commas it is"'),
    [["- Q1", "Q1 gives no quote"]],
  ],
  [
    "text behind a quote",
    edit('commas it is"', 'commas it is" he said'),
    [["- Q1", "Q1 gives no quote"]],
  ],
  [
    "a rejected decision with an empty quote when another option was chosen",
    edit(D2, "- D2: rejected", edit(D1, '- D1: rejected — quote: ""')),
    [["- D1", "D1 gives no quote"]],
    chosen({ option: "B" }),
  ],
  [
    "an invented quote",
    edit("do not wait, commas", "do not wait, semicolons"),
    [
      [
        "- Q1",
        'the quote of Q1 is not in the person\'s words: "do not wait, semicolons it is"',
      ],
    ],
  ],
  [
    "an invented quote of a rejected decision",
    edit(D1, '- D1: rejected — quote: "Only managers"'),
    [
      [
        "- D1",
        'the quote of D1 is not in the person\'s words: "Only managers"',
      ],
    ],
  ],
  [
    "out of scope without a reason",
    edit(D1, "- D1: settled, recommendation — out of scope: "),
    [["- D1", "D1 is out of scope without a reason"]],
  ],
  [
    "out of scope and nothing else",
    edit(D1, "- D1: settled, recommendation — out of scope"),
    [["- D1", "D1 is out of scope without a reason"]],
  ],
  [
    "the chosen part as another one",
    edit(D1, "- D1: settled, recommendation — P1"),
    [["- D1", "D1 goes to P1, which is not another part of the proposal"]],
  ],
  [
    "a part the proposal does not have",
    edit(D1, "- D1: settled, recommendation — P3"),
    [["- D1", "D1 goes to P3, which is not another part of the proposal"]],
  ],
  [
    "a place that is missing",
    edit(D1, "- D1: settled, recommendation"),
    [["- D1", 'not a line of "## Coverage": "- D1: settled, recommendation"']],
  ],
  [
    "a place of a rejected decision",
    edit(D1, "- D1: rejected — this item"),
    [["- D1", 'not a line of "## Coverage": "- D1: rejected — this item"']],
  ],
  [
    "a quote where the shape has none",
    edit(D1, `${D1} — quote: "do not wait"`),
    [["- D1", `not a line of "## Coverage": "${D1} — quote: "do not wait""`]],
  ],
  [
    "a line of an identifier without a state, once",
    edit(D1, "- D1: Settled by the client"),
    [["- D1", 'not a line of "## Coverage": "- D1: Settled by the client"']],
  ],
  [
    "a heading of level 1 in the issue",
    edit(LAST, `${LAST}# a\nb\n`),
    [["# a", LEVEL]],
  ],
  [
    "a heading of level 2 in the issue",
    edit(LAST, `${LAST}  ## a\n`),
    [["  ## a", LEVEL]],
  ],
  [
    "an underlined heading in the issue",
    edit(LAST, `${LAST}a title\n---\n`),
    [["a title", LEVEL]],
  ],
  [
    "a heading the setup does not name",
    edit(LAST, `${LAST}### Notes\n`),
    [["### Notes", 'the setup names no field "Notes"']],
  ],
  [
    "a heading the setup does not name in a comment",
    edit(LAST, `${LAST}a <!--\n### Notes\n-->\n`),
    [["### Notes", 'the setup names no field "Notes"']],
  ],
  [
    "a heading behind a comment on its line",
    edit(LAST, `${LAST}<!-- a --> ### Notes\n`),
    [["<!-- a", 'the setup names no field "Notes"']],
  ],
  [
    "a commented heading of a section, which hides nothing below it",
    edit(
      "### Done when\n",
      "<!--\n## Coverage\n-->\n### Done when\n- b\n",
      edit("PDF, and", "/home/al PDF, and"),
    ),
    [
      ["@second ## Coverage", LEVEL],
      ["- b", 'a criterion does not say how to check it: "b"'],
      ["/home/al", "the issue holds the home directory"],
    ],
  ],
  [
    "a commented heading of a section when there is no coverage",
    edit(
      "### Done when\n",
      "<!--\n## Coverage\n-->\n### Done when\n",
      VALID.replace(/## Coverage[\s\S]*?(?=## Issue)/, ""),
    ),
    [
      ["# Item", 'section "Coverage" is missing'],
      ["## Coverage", LEVEL],
    ],
  ],
  [
    "a commented heading of a field above an empty field",
    edit(
      `### Out of scope\n${LAST}`,
      "<!--\n### Out of scope\n-->\n### Out of scope \n",
    ),
    [
      [
        "@first ### Out of scope",
        'the field "Out of scope" stands in a comment',
      ],
      ["### Out of scope ", 'the part under "### Out of scope" is empty'],
    ],
  ],
  [
    "a commented heading of the criteria field, naming a criterion below the real one",
    edit(
      "### Done when\n",
      "### Done when \n- a\n",
      edit("A button on", "<!--\n### Done when:\n-->\nA button on"),
    ).replace("### Done when:", "### DONE WHEN"),
    [
      ["### DONE WHEN", 'the field "DONE WHEN" stands in a comment'],
      ["- a", 'a criterion does not say how to check it: "a"'],
    ],
  ],
  [
    "a second issue above fields, which are not missing",
    edit("### Done when\n", "## Issue\n\n### Done when\n"),
    [["@second ## Issue", 'section "Issue" stands twice']],
  ],
  [
    "a second issue, and a field that stands nowhere",
    edit(
      "### Done when\n",
      "## Issue\n\n### Done when\n",
      edit("### Out of scope\n", ""),
    ),
    [
      [
        "@first ## Issue",
        'the description has no part under a heading "### Out of scope"',
      ],
      ["@second ## Issue", 'section "Issue" stands twice'],
    ],
  ],
  [
    "a second issue below an empty field, and the field again",
    edit(LAST, "\n## Issue\n\n### Out of scope \na\n"),
    [
      ["@first ### Out of scope", 'the part under "### Out of scope" is empty'],
      ["@second ## Issue", 'section "Issue" stands twice'],
    ],
  ],
  [
    "a coverage between two fields, reading its lines alone",
    edit(
      "### Done when\n",
      `## Coverage\n- Choice: 2026-12-12-3-choice.md\n${D1}\n${D2}\n\n### Done when\n`,
      VALID.replace(/## Coverage[\s\S]*?(?=## Issue)/, ""),
    ),
    [
      ["## Coverage", 'section "Coverage" is out of order'],
      ["## Coverage", "Q1 has no line in the coverage"],
    ],
  ],
  [
    "a title underlined below a comment inside its line",
    edit(LAST, `${LAST}\nSummary <!--\nnote -->\n---\n`),
    [["note -->", LEVEL]],
  ],
  [
    "a title below text behind a comment",
    edit(LAST, `${LAST}\nSummary <!--\n2. a --> b\n---\n`),
    [["2. a", LEVEL]],
  ],
  [
    "a title below two comments inside its lines",
    edit(LAST, `${LAST}\nSummary <!--\na --> <!-- b -->\n---\n`),
    [["a -->", LEVEL]],
  ],
  [
    "a title whose underline of - stands inside the comment",
    edit(LAST, `${LAST}\nSummary <!-- note\n---\n-->\n`),
    [["Summary", LEVEL]],
  ],
  [
    "a title whose underline of = stands inside the comment",
    edit(LAST, `${LAST}\nSummary <!-- note\n===\n-->\n`),
    [["Summary", LEVEL]],
  ],
  [
    "a field that stands twice",
    edit(LAST, `${LAST}### what\na\n`),
    [["### what", 'the field "what" stands twice']],
  ],
  [
    "text before the first field, once",
    edit("### What", "a\nb\n\n### What"),
    [["a", 'text before the first field of "## Issue"']],
  ],
  [
    "a comment before the first field",
    edit("### What", "<!-- a -->\n### What"),
    [["<!--", 'text before the first field of "## Issue"']],
  ],
  [
    "a missing field",
    edit("### Out of scope\n", ""),
    [
      [
        "## Issue",
        'the description has no part under a heading "### Out of scope"',
      ],
    ],
  ],
  [
    "an empty field",
    edit(LAST, "_No response_\n"),
    [["### Out of scope", 'the part under "### Out of scope" is empty']],
  ],
  [
    "a criteria field without a criterion",
    VALID.replace(/(### Done when\n)[\s\S]*?\n\n/, "$1\n"),
    [["### Done when", 'the part under "### Done when" holds no criterion']],
  ],
  [
    "a criteria field that stands twice",
    edit(LAST, `${LAST}### Done when:\n`).replace(
      "### Done when:",
      "### DONE WHEN",
    ),
    [
      [
        "### Done when",
        'the description has 2 parts under a heading "### Done when", and the criteria are read from one',
      ],
      ["### DONE WHEN", 'the field "DONE WHEN" stands twice'],
    ],
  ],
  [
    "an issue that is empty",
    VALID.slice(0, VALID.indexOf("### What")),
    CONTEXT.tracker.requiredFields.map((name) => [
      "## Issue",
      `the description has no part under a heading "### ${name}"`,
    ]),
  ],
  [
    "a criterion that does not say how to check it",
    edit(" — check: `npm test`, a case for each role", ""),
    [
      [
        "- A user",
        'a criterion does not say how to check it: "A user who is no manager sees no button"',
      ],
    ],
  ],
  [
    "a criterion with nothing after its check",
    edit("check: `npm test`, a case for each role", "check: "),
    [
      [
        "- A user",
        'a criterion does not say how to check it: "A user who is no manager sees no button — check:"',
      ],
    ],
  ],
  [
    "a criterion with nothing before its check",
    edit("- A user who is no manager sees no button", "-"),
    [
      [
        "- — check",
        'a criterion does not say how to check it: "— check: `npm test`, a case for each role"',
      ],
    ],
  ],
  [
    "a criterion below one of many lines, at its own line",
    edit(
      FIRST_CRITERION,
      "- b\n  a\n  c — check: d\n```\n\na\n```\n\n- a\n```\nx\n```\na",
    ),
    [
      ["- a", 'a criterion does not say how to check it: "a ``` x ```"'],
      ["@second a", 'a criterion does not say how to check it: "a"'],
    ],
  ],
  [
    "the path of the topics folder in the issue",
    edit("PDF, and", "See `.winch/topics/report/a.md`. PDF, and"),
    [["See", 'the issue names a file of the topic: ".winch/topics"']],
  ],
  [
    "the path of the topics folder in a comment",
    edit(LAST, `${LAST}<!-- .winch/topics/report -->\n`),
    [["<!--", 'the issue names a file of the topic: ".winch/topics"']],
  ],
  [
    "the name of a topic file in a code block",
    edit(LAST, `${LAST}\`\`\`\ncat 2026-12-12-1-source.md\n\`\`\`\n`),
    [["cat", 'the issue names a file of the topic: "2026-12-12-1-source.md"']],
  ],
  [
    "the name of a topic file in the title",
    edit("Download the monthly report as CSV", "Do 2026-12-12-3-choice.md"),
    [
      [
        "# Item",
        'the issue names a file of the topic: "2026-12-12-3-choice.md"',
      ],
    ],
  ],
  [
    "a path of the clone",
    edit("PDF, and", "In `/home/al/dev/app/src/a.ts`. PDF, and"),
    [["In", "the issue holds the path of this clone"]],
  ],
  [
    "a path of the home directory",
    edit("PDF, and", "In /home/al/notes.txt. PDF, and"),
    [["In", "the issue holds the home directory"]],
  ],
  [
    "a path of the clone in the title",
    edit("Download the monthly report as CSV", "Fix /home/al/dev/app"),
    [["# Item", "the issue holds the path of this clone"]],
  ],
  [
    "a code block that does not close, reading no heading in it",
    edit(LAST, `${LAST}\`\`\`sh\n### Notes\n`),
    [["```sh", "the fenced code block is not closed"]],
  ],
  [
    "a code block that opens after a blank",
    edit(LAST, `${LAST}- a\n  ~~~\n  b\n  ~~~\n`),
    [["@first   ~~~", BLANK("  ~~~")]],
  ],
  [
    "a code block on the line of a list item, which hides a heading",
    edit(LAST, `${LAST}1. ~~~\n   b\n~~~\n\n### Notes\n\n~~~\n`),
    [["1. ~~~", LIST("1. ~~~")]],
  ],
  [
    "a stop without a line",
    "# Stop: question\n",
    [
      [
        "# Stop",
        'the stop gives no "- Question: <what a person has to decide>" line',
      ],
    ],
  ],
  [
    "a stop with a line of another kind",
    "# Stop: spec\n- Shared decision: a\n- Question: b\n",
    [["- Question", 'not a line of a stop: "- Question: b"']],
  ],
  [
    "a stop with a line without text",
    "# Stop: question\n- Question: a\n- Question: \n",
    [["@second - Question", 'not a line of a stop: "- Question: "']],
  ],
  [
    "a stop with a section of an item",
    "# Stop: question\n- Question: a\n\n## Issue\n",
    [["## Issue", 'not a line of a stop: "## Issue"']],
  ],
  [
    "a split with one result",
    "# Stop: split\n- Result: a\n",
    [["# Stop", "a split needs two results"]],
  ],
  [
    "a split without a result",
    "# Stop: split\n",
    [
      [
        "# Stop",
        'the stop gives no "- Result: <a result that can be shown on its own>" line',
      ],
    ],
  ],
];

describe("what the reader of an item draft refuses (#110)", () => {
  for (const [name, text, problems, context] of REFUSED) {
    it(`refuses ${name}`, () => {
      const expected = problems.map(([start, reason]) => {
        const [, which, rest] = /^@(first|second) (.*)$/.exec(start) ?? [];
        if (rest === undefined) return `line ${lineOf(start, text)}: ${reason}`;
        const at = text
          .split("\n")
          .flatMap((line, i) => (line.startsWith(rest) ? [i + 1] : []));
        assert.equal(at.length, 2);
        return `line ${at[which === "first" ? 0 : 1]}: ${reason}`;
      });
      assert.deepEqual(read(text, context), {
        draft: null,
        problems: expected,
      });
    });
  }

  it("refuses a quote with another word, mark or letter case when the words break over lines", () => {
    const words = "only managers see\r\nthe button; do not wait, commas it is";
    for (const quote of [
      "only managers saw the button",
      "only managers see the button, do not wait",
      "only managers see; the button",
      "Only managers see the button",
      "only managers seethe button",
    ]) {
      const text = edit("only managers see the button", quote);
      assert.deepEqual(read(text, chosen({ words })).problems, [
        `line ${lineOf("- H1", text)}: the quote of H1 is not in the person's words: "${quote}"`,
      ]);
    }
  });

  /** The number of the line below the last one of VALID, where a case adds its text. */
  const N = VALID.split("\n").length;
  const TAG = (tag: string) =>
    `"${tag}" is a tag, which GitHub does not show: write it in backticks on one line, or leave it out`;
  const OPEN = (where: string) =>
    `"<!--" is not closed ${where}, and GitHub can hide what follows it: close it there, leave it out, or write it in backticks on one line`;
  const ON_LINE = "on its line";
  const HIDES = (what: string) =>
    `"${what}" hides what stands in it on GitHub, but the run reads it: leave it out, or write it in backticks on one line`;
  const SHOWN = (line: string) =>
    `"<!--" is closed for the run, but "${line}" ends its paragraph on GitHub, which shows the comment: close it on its line, or leave it out`;
  const WIDE =
    "the row has more cells than the head of its table, and GitHub drops the rest: write `\\|` for a `|` inside a cell";

  it("refuses a section between two fences in raw HTML (#129)", () => {
    const twice = (block: string) =>
      `${VALID}\n${block}\n### Decisions\n- D3: x\n\n${block}`;
    // The reader takes the heading for a line of the code block, as it has no raw HTML.
    assert.deepEqual(read(twice("<details>\n```\n</details>\n")).problems, [
      `line ${N + 1}: ${TAG("<details>")}`,
      `line ${N + 10}: ${TAG("</details>")}`,
    ]);
    // The take reads no comment, so here it sees the heading as GitHub does.
    assert.deepEqual(read(twice("<!--\n```\n-->\n")).problems, [
      `line ${N + 5}: the setup names no field "Decisions"`,
    ]);
  });

  it("refuses a code block that opens in a comment over more than one line (#129)", () => {
    assert.deepEqual(read(`${VALID}a <!-- b\n~~~\n-->\n`).problems, [
      `line ${N + 1}: the fenced code block is not closed`,
    ]);
  });

  it("refuses each tag in a field, at its line (#129)", () => {
    for (const [text, tag, n = N] of [
      ["the file is named <month>.csv", "<month>"],
      ["winch publish <item-ref> writes", "<item-ref>"],
      ["an Array<Row> of rows", "<Row>"],
      ["a <br> b", "<br>"],
      ["<span>a", "<span>"],
      ["a </p> b", "</p>"],
      ["a <month\nname> b", "<month name>"],
      ["<div a", "<div"],
      ["- <month>", "<month>"],
      ["a `b\nc` <month> `d", "<month>", N + 1],
      ["<!-- a --> <month>", "<month>"],
      ["<!-- a\n--> <month>", "<month>", N + 1],
      ["<!-- a --> \\<month>", "<month>"],
      ["<!-- a --> `<month>`", "<month>"],
      ["a <!-- b --> <month>", "<month>"],
      ["a <!-- <month>", "<month>"],
    ] as const) {
      assert.deepEqual(
        read(`${VALID}${text}\n`).problems,
        [`line ${n}: ${TAG(tag)}`],
        text,
      );
    }
  });

  it("refuses a <details>, closed or not, also where its end is none (#129)", () => {
    const cases: [text: string, ...tags: [at: number, tag: string][]][] = [
      ["<details>", [0, "<details>"]],
      ["<details>\n\na\n\n</details>", [0, "<details>"], [4, "</details>"]],
      [
        "<details>\n\nWrite `foo\nbar </details>` here",
        [0, "<details>"],
        [3, "</details>"],
      ],
      ["<details>\n\na <!-- b\nx </details>\n-->", [0, "<details>"]],
      ["<details>\n\n>     </details>", [0, "<details>"], [2, "</details>"]],
    ];
    for (const [text, ...tags] of cases) {
      assert.deepEqual(
        read(`${VALID}${text}\n`).problems,
        tags.map(([at, tag]) => `line ${N + at}: ${TAG(tag)}`),
        text,
      );
    }
  });

  it("refuses a tag in the title, in the coverage, in a criterion and in a stop (#129)", () => {
    for (const [from, to, start] of [
      ["report as CSV", "report as <month>", "# Item"],
      [D1, D1.replace("this item", "out of scope: <month>"), "- D1"],
      ["- The file holds", "- The <month> file holds", "- The"],
    ] as const) {
      const text = edit(from, to);
      assert.deepEqual(read(text).problems, [
        `line ${lineOf(start, text)}: ${TAG("<month>")}`,
      ]);
    }
    assert.deepEqual(
      read("# Stop: question\n- Question: a <month>\n").problems,
      [`line 2: ${TAG("<month>")}`],
    );
  });

  it("takes what looks like a tag and is shown on GitHub, and one in a comment (#129)", () => {
    for (const text of [
      "`<month>` and `Array<Row>`",
      "```\n<month>\n<div>\n```",
      "<https://example.com/a> and <a@example.com>",
      "a < b, 1 < 2 > 0 and Map<string, number>",
      "<a_b>, <a.b>, <1st>, <month,year>, <name|id> and <path/to>",
      "a \\<month> b and &lt;month>",
      "<!-- <month> -->",
      "<!-- a\n<div>\n-->",
      "a <!-- <month>\n<b> --> c",
    ]) {
      const { draft, problems } = read(`${VALID}${text}\n`);
      assert.deepEqual(problems, [], text);
      assert.ok(draft?.kind === "item" && draft.description.endsWith(text));
    }
  });

  it("refuses a row with more cells than the head of its table (#129)", () => {
    const head = "| step | command |\n| --- | --- |\n";
    for (const [row, reason] of [
      ["| list | `cat a | grep b` |", WIDE],
      ["| `x | <!-- a -->` |", HIDES("<!--")],
    ] as const) {
      assert.deepEqual(
        read(`${VALID}\n${head}${row}\n`).problems,
        [`line ${N + 3}: ${reason}`],
        row,
      );
    }
    for (const text of [
      `${head}| list | \`cat a \\| grep b\` |`,
      `${head}| list |`,
      "`cat a | grep b | sort`",
    ]) {
      assert.deepEqual(read(`${VALID}\n${text}\n`).problems, [], text);
    }
  });

  it("refuses a comment that is still open at the end (#129)", () => {
    assert.deepEqual(read(`${VALID}<!-- a\n\nb\n`).problems, [
      `line ${N}: ${OPEN("before the end of the text")}`,
    ]);
  });

  it("refuses a comment in a list item or a quote that goes over its line (#129)", () => {
    for (const comment of [
      "- <!--\n-->",
      "> <!--\n-->",
      "1. <!-- a\n   b -->",
      "- [ ] <!--\n-->",
      "- x\n\n  <!--\n-->",
      "> - <!--\n-->",
      "- a <!-- b\n    <!-- c",
      "<!-- a --> <!-- b\n-->",
      "> a <!-- b\n> - c\n> -->",
      "- > a <!-- b\n  > - c\n  > -->",
    ]) {
      const n =
        N + 1 + comment.split("\n").findLastIndex((l) => l.includes("<!--"));
      assert.deepEqual(
        read(`${VALID}\n${comment}\n`).problems,
        [`line ${n}: ${OPEN(ON_LINE)}`],
        comment,
      );
    }
  });

  it("refuses a comment in a line when a line before its end leaves the paragraph (#129)", () => {
    for (const [text, line] of [
      ["The page is slow <!-- todo:\n- w\n-->", "- w"],
      ["a <!-- b\n1. c\n-->", "1. c"],
      ["a <!-- b\n> c\n-->", "> c"],
      ["a <!-- b\n***\n-->", "***"],
      ["a <!-- b\n<!-- c\n-->", "<!-- c"],
      ["a <!-- b\nc\n- d -->", "- d -->"],
      ["- a <!-- b\n- c\n-->", "- c"],
      ["1. a\n\n       b <!-- c\n   d -->", "   d -->"],
      ["| a <!-- b |\n| - |\n| c --> |", "| - |"],
      ["a <!-- b\n| c --> d |\n| --- |", "| c --> d |"],
      ["a <!-- b\nc <!-- d\n- e\n-->", "- e"],
      ["- a <!-- later:\n    - b -->", "    - b -->"],
      ["- a <!-- later:\n    - b\n    -->", "    - b"],
      ["10. a <!-- b\n    - c -->", "    - c -->"],
      ["- a\n  - b <!-- c\n    - d -->", "    - d -->"],
      ["- a <!-- b\n\t- c -->", "\t- c -->"],
      ["- a <!-- b\n    1. c -->", "    1. c -->"],
      ["- a <!-- b\n    > c -->", "    > c -->"],
      ["- a <!-- b\n    #### c -->", "    #### c -->"],
      ["- a <!-- b\n    ***\n    -->", "    ***"],
      ["- a <!-- b\n    <!-- c -->", "    <!-- c -->"],
    ] as const) {
      const n = N + 1 + text.split("\n").findIndex((l) => l.includes("<!--"));
      assert.deepEqual(
        read(`${VALID}\n${text}\n`).problems,
        [`line ${n}: ${SHOWN(line)}`],
        text,
      );
    }
    const last =
      "- A user who is no manager sees no button — check: `npm test`, a case for each role";
    const text = edit(
      last,
      `${last} <!-- later:\n- An empty month gives a file with the head only — check: \`npm test\`\n-->`,
    );
    assert.deepEqual(read(text).problems, [
      `line ${lineOf("- A user", text)}: ${SHOWN("- An empty month gives a file with the head only — check: `npm test`")}`,
    ]);
  });

  it("does not refuse a comment that a heading ends: the run and GitHub read it alike (#169)", () => {
    assert.deepEqual(read(`${VALID}\na <!-- b\n#### c\n-->\n`).problems, []);
  });

  it("refuses a comment that the run drops in a nested criterion (#129)", () => {
    const text = edit(
      "a case with a filter\n",
      "a case with a filter <!-- later:\n    - An empty month — check: `npm test` -->\n",
    );
    assert.deepEqual(read(text).problems, [
      `line ${lineOf("- The file", text)}: ${SHOWN("    - An empty month — check: `npm test` -->")}`,
    ]);
  });

  it("refuses a comment in what can be code for its blanks (#129)", () => {
    for (const code of [
      "Run this:\n\n    winch step plan 7 <!-- delete the rows -->",
      "a\n\n    <!-- b -->",
      "a\n\n\tb <!-- c -->",
      "- a\n\n      b <!-- c -->",
      "a\n\n    b\n    c <!-- d -->",
    ]) {
      const n = N + code.split("\n").length;
      assert.deepEqual(
        read(`${VALID}\n${code}\n`).problems,
        [
          `line ${n}: "<!--" is closed for the run, but the line can be code on GitHub, which shows the comment: leave it out, or start the line at the left edge`,
        ],
        code,
      );
    }
  });

  it("refuses a tag that starts a block in a comment inside a line (#129)", () => {
    assert.deepEqual(read(`${VALID}a <!-- b\n<div>\n-->\n`).problems, [
      `line ${N + 1}: ${TAG("<div")}`,
    ]);
  });

  it("refuses a comment in the title and in the coverage (#129)", () => {
    for (const [from, to, start] of [
      ["report as CSV", "report <!-- a -->", "# Item"],
      [D1, `${D1.replace("this item", "out of scope: a <!-- b -->")}`, "- D1"],
    ] as const) {
      const text = edit(from, to);
      assert.deepEqual(read(text).problems, [
        `line ${lineOf(start, text)}: ${HIDES("<!--")}`,
      ]);
    }
  });

  it("refuses raw HTML whose text the take reads and GitHub hides, closed or not (#129)", () => {
    for (const [html, what] of [
      ["<?php\na\n?>", "<?"],
      ["<?php", "<?"],
      ["a <? b ?>", "<?"],
      ["<![CDATA[ a ]]>", "<![CDATA["],
      ["> <![CDATA[", "<![CDATA["],
      ["<!X a>", "<!X"],
      ["- <!doctype html>", "<!d"],
      ["<!-- a --> `<!-- b -->`", "<!--"],
      [
        "See the note ` here\n<!--\ndelete the rows\n-->\nand `src/x.js` too",
        "<!--",
      ],
      ["- a ` b\n- c <!-- d\n  e --> f ` g", "<!--"],
    ] as const) {
      const n = N + html.split("\n").findIndex((line) => line.includes(what));
      assert.deepEqual(
        read(`${VALID}${html}\n`).problems,
        [`line ${n}: ${HIDES(what)}`],
        html,
      );
    }
  });

  it("takes a comment that both readers drop, and its characters in code (#129)", () => {
    for (const html of [
      "<!-- a\n\nb -->",
      "<!--\n```\n-->",
      "<!-->",
      "- <!-- a --> b",
      "> <!-- a -->",
      "a <!-- b",
      "> a <!-- b",
      "a <!-- b\nc --> d",
      "a <!-- b\nc <!-- d --> e",
      "a <!-- b\n\n- c\n-->",
      "- a <!-- b\n  c -->",
      "- a <!-- b\n    c -->",
      "a <!-- b\nc `-->` d\n- e",
      "- a <!-- b -->",
      "- a\n    - b <!-- c -->",
      "- a\n\n    - b <!-- c -->",
      "a\n    b <!-- c -->",
      "<!-- a\n    b --> <!-- c -->",
      "x ` y\n| `<b>` |\n| --- |",
      "<!-- <?php a ?> -->",
      "a <! b",
      "`<!--`, `<details>`, `<?` and `<!X`",
      "- `<!--`",
      "`<!--` a <!-- b -->",
      "```\n- <!--\n<details>\n<?php\n<!X\n```",
    ]) {
      const { draft, problems } = read(`${VALID}${html}\n`);
      assert.deepEqual(problems, [], html);
      assert.ok(draft?.kind === "item" && draft.description.endsWith(html));
    }
  });

  it("refuses a line that looks like a list item but goes on with the text above --- (#129)", () => {
    for (const [text, n] of [
      ["See step\n2. below\n---", N + 2],
      ["See step\n*\n---", N + 2],
      ["- a\n<!-- b -->\n  text\n2. c\n---", N + 4],
    ] as const) {
      assert.deepEqual(read(`${VALID}\n${text}\n`).problems, [
        `line ${n}: ${LEVEL}`,
      ]);
    }
  });

  it("takes a list above a rule (#129)", () => {
    for (const text of [
      "1. a\n2. b\n---",
      "1. first\n   more\n2. second\n---",
      "See step\n- below\n---",
    ]) {
      assert.deepEqual(read(`${VALID}\n${text}\n`).problems, [], text);
    }
  });

  it("refuses the name of a topic file in an emphasis over its paragraph (#129)", () => {
    for (const [text, line = 0] of [
      ["_notes.md and my_file.js are old_"],
      ["_notes.md says commas,\nand so it stays._"],
      ["_a\nnotes.md and\n_notes.md b_ c_", 1],
      ["_notes.md and https://e.org/a b_"],
      ["_notes.md https://e.org/a_"],
      ["_notes.md names `_id` fields_"],
      ["_notes.md, not [it](src/_a.js), is old_"],
      ["_notes.md and __a__ are old_"],
      ["___notes.md_ a__"],
      ["**_notes.md_**"],
      ["_`a` is old_, _notes.md b_"],
      ["\u{1f642}_notes.md a_"],
      ["- _notes.md a\n  b_"],
      ["> _notes.md a\n> b_"],
    ] as const) {
      const topic = { folder: ".winch/topics", files: ["notes.md"] };
      assert.deepEqual(
        read(`${VALID}\n${text}\n`, { ...CONTEXT, topic }).problems.slice(0, 1),
        [
          `line ${N + 1 + line}: the issue names a file of the topic: "notes.md"`,
        ],
        text,
      );
    }
  });

  it("refuses a topics folder of one name in an emphasis (#129)", () => {
    const topic = { folder: "topics", files: [] };
    assert.deepEqual(
      read(`${VALID}_topics/item_draft.md_\n`, { ...CONTEXT, topic }).problems,
      [`line ${N}: the issue names a file of the topic: "topics/"`],
    );
  });

  it("takes a name that starts with _ (#129)", () => {
    for (const text of [
      "_page.md",
      "_page.md and __init__.py",
      "_page.md and _other_",
      "_page.md and a _ b",
      "_page.md and my_file.js",
      "_page.md\n\na_",
      "- _page.md\n- a_",
      "_page.md and `a_`",
      "_page.md\nSee https://e.org/foo_/bar.",
      "_page.md and [a](foo_(b)_/c)",
      "_page.md and [a](<foo_ b>)",
      '_page.md and [a](foo_/b "c_ d")',
      "> _page.md\n>\n> foo_.ts",
      "| a |\n| - |\n| _page.md |\n| foo_.ts |",
      "`_page.md` and a_",
      "```\n_page.md\na_\n```",
    ]) {
      const topic = { folder: ".winch/topics", files: ["page.md"] };
      assert.deepEqual(
        read(`${VALID}\n${text}\n`, { ...CONTEXT, topic }).problems,
        [],
        text,
      );
    }
  });

  it("takes %20 as part of a name, and a blank as its end (#129)", () => {
    const files = ["notes.md", "User Spec.md"];
    for (const [text, name, folder = "topics"] of [
      ["[x](src/release%20notes.md)", null],
      ["See src/release%20notes.md", null],
      ["See `release%20notes.md`", null],
      ["[x](notes.md%20old.txt)", null],
      ["hot%20topics/a", null],
      ["[x](<src/release notes.md>)", "notes.md"],
      ["See src/release notes.md", "notes.md"],
      ["[x](%20notes.md)", "notes.md"],
      ["[x](user%20spec.md)", "User Spec.md"],
      ["See User Spec.md", "User Spec.md"],
      ["my%20topics/a", "my topics/", "my topics"],
      ["docs/my%20topics/a", "docs/my topics", "docs/my topics"],
      ["docs/my topics/a", "docs/my topics", "docs/my topics"],
    ] as const) {
      const topic = { folder, files };
      assert.deepEqual(
        read(`${VALID}${text}\n`, { ...CONTEXT, topic }).problems,
        name === null
          ? []
          : [`line ${N}: the issue names a file of the topic: "${name}"`],
        text,
      );
    }
  });

  it("refuses a topics folder of one name from the root, from below and in a link to a branch (#129)", () => {
    const topic = { folder: "topics", files: [] };
    for (const [text, found] of [
      ["../topics/a", true],
      ["../../topics/a", true],
      ["/topics/a", true],
      ["[x](/topics/a)", true],
      ["**/topics/a**", true],
      ["_/topics/a_", true],
      ["src/[lang]/topics/page.tsx", false],
      [`\${base}/topics/index.ts`, false],
      ["app/(docs)/topics/page.tsx", false],
      ["/users/{id}/topics/1", false],
      ["`/users/<id>/topics/1`", false],
      ["src/*/topics/a.ts", false],
      ["src/**/topics/a.ts", false],
      ["https://github.com/o/r/blob/main/topics/a", true],
      ["https://github.com/o/r/tree/main/topics/a", true],
      ["https://github.com/o/r/raw/main/Topics/a", true],
      ["https://github.com/o/r/blob/main/src/topics/a", false],
      ["https://example.com/topics/a", false],
      ["~/topics/a", false],
      ["src/topics/index.js", false],
      ["hot-topics/a", false],
      ["../hot-topics/a", false],
      ["/topics", false],
    ] as const) {
      assert.deepEqual(
        read(`${VALID}${text}\n`, { ...CONTEXT, topic }).problems,
        found
          ? [`line ${N}: the issue names a file of the topic: "topics/"`]
          : [],
        text,
      );
    }
  });

  it("refuses each pair the table does not give for the kind of identifier", () => {
    for (const [id, line, pair] of [
      ["Q1", Q1, "settled, recommendation"],
      ["Q1", Q1, "assumption, recommendation"],
      ["Q1", Q1, "rejected"],
      ["D1", D1, "open"],
      ["D1", D1, "settled"],
      ["D1", D1, "rejected, choice"],
      ["D1", D1, "done"],
      ["D1", D1, "constructor"],
      ["H1", H1, "open"],
      ["H1", H1, "rejected"],
      ["H1", H1, "assumption, recommendation"],
    ] as const) {
      const text = edit(line, `- ${id}: ${pair} — P2`);
      assert.deepEqual(read(text).problems, [
        `line ${lineOf(`- ${id}`, text)}: ${id} cannot be ${pair}`,
      ]);
    }
  });

  it("refuses any other place", () => {
    for (const place of ["later", "P2 later", "see P2", "now out of scope"]) {
      const line = `- D1: settled, recommendation — ${place}`;
      const text = edit(D1, line);
      assert.deepEqual(read(text).problems, [
        `line ${lineOf("- D1", text)}: not a line of "## Coverage": "${line}"`,
      ]);
    }
  });

  it("refuses a file of the topic in any spelling of its name", () => {
    const files = [
      "spec",
      "仕様.md",
      "User Spec.md",
      "Notes.md",
      "re\u0301sume\u0301.pdf",
      "a+b (1).md",
    ];
    const n = VALID.split("\n").length;
    for (const [text, name, folder] of [
      ["[spec](user%20spec.md)", "User Spec.md"],
      ["See notes.md.", "Notes.md"],
      ["See ./NOTES.md", "Notes.md"],
      ["_notes.md_ and **more**", "Notes.md"],
      ["**notes.md**", "Notes.md"],
      ["_notes.md is old_", "Notes.md"],
      ["_notes.md._", "Notes.md"],
      ["__notes.md (v1)__", "Notes.md"],
      ["notes.md_old", "Notes.md"],
      ["notes.mdを参照", "Notes.md"],
      ["仕様.mdを確認", "仕様.md"],
      ["See `./spec`.", "spec"],
      ["_./topics._", "topics/", "topics"],
      ["_topics/a_", "topics/", "topics"],
      ["./topics/a", "topics/", "topics"],
      ["web/.winch/topics/a", ".winch/topics"],
      ["src/notes.md and notes.md", "Notes.md"],
      ["r\u00e9sum\u00e9.pdf", "re\u0301sume\u0301.pdf"],
      ["r%C3%A9sum%c3%a9.pdf", "re\u0301sume\u0301.pdf"],
      ["(A+B (1).md)", "a+b (1).md"],
      [".Winch/Topics/report", ".winch/topics"],
      [".winch%2Ftopics/r", ".winch/topics"],
      ["See `./topics`.", "topics/", "topics"],
      ["Topics/a", "topics/", "topics"],
    ] as const) {
      const context = {
        ...CONTEXT,
        topic: { folder: folder ?? ".winch/topics", files },
      };
      assert.deepEqual(
        read(`${VALID}${text}\n`, context).problems,
        [`line ${n}: the issue names a file of the topic: "${name}"`],
        text,
      );
    }
  });

  it("names a criterion at its own line, whatever stands above it", () => {
    for (const above of [
      "",
      "- b\n  a\n  c — check: d",
      "- b\n            — check: d\n  a",
      "b — check: d\n```\n\n\n\n\n\n\n\n\na\n```",
      "- b — check: d\n\n---\n-\n```\n```",
      "| b — check: d |\n| --- |",
      "- b — check: ok\n```\n```\n  a",
      "```sh\n\n```",
    ]) {
      for (const [criterion, found] of [
        ["a", "a"],
        ["- [x] a", "a"],
        ["#### a", "a"],
        ["- Done when a", "Done when a"],
        ["```sh \na\n```", "```sh a ```"],
      ] as const) {
        const text = edit(
          "### Done when\n",
          `### Done when\n${above}\n\n${criterion}\n\n`,
        );
        const n = lineOf("### Done when", text) + above.split("\n").length + 2;
        assert.deepEqual(read(text).problems, [
          `line ${n}: a criterion does not say how to check it: "${found}"`,
        ]);
      }
    }
  });

  it("names a criterion at its own line when it looks like a heading or a rule", () => {
    for (const [text, found] of [
      ["    # run tests\n- Second", ["# run tests", "Second"]],
      ["---\n- --- is rejected", [null, "--- is rejected"]],
      ["---\n- x is rejected", [null, "x is rejected"]],
      ["_No response_\n- a", ["_No response_", "a"]],
    ] as const) {
      const file = edit("### Done when\n", `### Done when\n${text}\n`);
      const n = lineOf("### Done when", file) + 1;
      assert.deepEqual(
        read(file).problems,
        found.flatMap((criterion, index) =>
          criterion === null
            ? []
            : [
                `line ${n + index}: a criterion does not say how to check it: "${criterion}"`,
              ],
        ),
      );
    }
  });

  it("refuses bytes that are not UTF-8, at their line", () => {
    const [before, after] = VALID.split("PDF") as [string, string];
    assert.deepEqual(
      readItemDraft(
        Buffer.concat([
          Buffer.from(before),
          Buffer.from([0xe9]),
          Buffer.from(after),
        ]),
        CONTEXT,
      ),
      {
        draft: null,
        problems: [`line ${lineOf("PDF", VALID)}: the file is not UTF-8 text`],
      },
    );
  });

  it("refuses a file that starts with a blank line or is empty", () => {
    for (const text of [`\n${VALID}`, "\n# Stop: spec\n- Shared decision: a"]) {
      assert.deepEqual(read(text).problems, [`line 1: ${TITLE}`]);
    }
    assert.deepEqual(read("").problems, [
      `line 1: ${TITLE}`,
      'line 1: section "Issue" is missing',
      'line 1: section "Coverage" is missing',
    ]);
  });

  it("counts the lines of winch's block", () => {
    const text = edit(LAST, `${LAST}### Notes\n`);
    const stamped = stampBlock(text, [["attempt", "1"]]);
    assert.equal(lineOf("### Notes", stamped), lineOf("### Notes", text) + 3);
    assert.deepEqual(read(stamped).problems, [
      `line ${lineOf("### Notes", stamped)}: the setup names no field "Notes"`,
    ]);
  });

  it("reports every fault, in the order of the lines", () => {
    let text = edit("Download the monthly report as CSV", "In /home/al/a");
    text = edit(D1, "- D1: rejected", text);
    text = edit(" — check: `npm test`, a case with a filter", "", text);
    text = edit(`${D2}\n`, "", text);
    text = `${text}### Notes\n.winch/topics\n`;
    assert.deepEqual(read(text).problems, [
      "line 1: the issue holds the home directory",
      `line ${lineOf("## Coverage", text)}: D2 has no line in the coverage`,
      `line ${lineOf("- D1", text)}: D1 is rejected without a quote, but the recommended option was chosen`,
      `line ${lineOf("- The file", text)}: a criterion does not say how to check it: "The file holds the rows the page shows"`,
      `line ${lineOf("### Notes", text)}: the setup names no field "Notes"`,
      `line ${lineOf(".winch", text)}: the issue names a file of the topic: ".winch/topics"`,
    ]);
  });

  it("repeats no path of the machine in a problem", () => {
    const text = edit(D1, "/home/al/dev/app/src/a.ts and /home/al/b");
    const { problems } = read(`${text}### /home/al/c\n`);
    assert.deepEqual(problems, [
      `line ${lineOf("## Coverage", text)}: D1 has no line in the coverage`,
      `line ${lineOf("/home", text)}: not a line of "## Coverage": "src/a.ts and ~/b"`,
      `line ${VALID.split("\n").length}: the setup names no field "~/c"`,
      `line ${VALID.split("\n").length}: the issue holds the home directory`,
    ]);
  });

  it("takes a topics folder of one name only as a path", () => {
    for (const [folder, text, found] of [
      ["topics", "The topics of the client.", null],
      ["topics", "See topics/a.", "topics/"],
      ["docs/topics", "See docs/topics.", "docs/topics"],
    ] as const) {
      const context = { ...CONTEXT, topic: { folder, files: [] } };
      assert.deepEqual(
        read(`${VALID}${text}\n`, context).problems,
        found === null
          ? []
          : [
              `line ${VALID.split("\n").length}: the issue names a file of the topic: "${found}"`,
            ],
      );
    }
  });

  it("throws for a part the proposal does not have", () => {
    assert.throws(
      () => read(VALID, chosen({ part: "P7" })),
      /the proposal has no part P7/,
    );
  });

  it("throws for such a part whatever the file holds", () => {
    const context = chosen({ part: "P7" });
    for (const content of [
      Buffer.from("# Stop: spec\n- Shared decision: a\n"),
      Buffer.from([0xe9]),
    ]) {
      assert.throws(
        () => readItemDraft(content, context),
        /the proposal has no part P7/,
      );
    }
  });
});

/** What the reader gives of an item, in the order and the shapes of the file. */
function given(draft: ItemDraft): Given[] {
  assert.ok(draft.kind === "item");
  const lines = draft.coverage.map(
    ({ id, state, mode, place, quote }) =>
      `${id}: ${state}${mode === null ? "" : `, ${mode}`}${place === null ? "" : ` — ${place}`}${quote === null ? "" : ` — quote: "${quote}"`}`,
  );
  return [
    { heading: rendered(`# Item: ${draft.title}`), items: [], words: [] },
    {
      heading: "## Coverage",
      items: [`Choice: ${CONTEXT.choice.file}`, ...lines].map(rendered),
      words: [],
    },
    { heading: "## Issue", items: [], words: [] },
    ...descriptionFields(draft.description).map(({ name, text }) => ({
      heading: rendered(`### ${name}`),
      items: [],
      words: wordsOf(text),
      whole: true,
    })),
  ];
}

describe("the reader of an item draft and the page GitHub shows (#129)", () => {
  it("leaves out a comment in code only below a lone backtick of another block", () => {
    const lost = "under # a the reader does not give w1";
    for (const [page, difference, isLeftOut] of [
      ["a ` b\n- c `<!-- w1 -->` d", lost, true],
      ["a ` b\n- c <!-- w1 --> d", lost, false],
      ["a b\n- c ` d `<!-- w1 --> e", lost, false],
      [
        "a ` b\n- c `<!-- w1 -->` d",
        "under # a the page does not show w1",
        false,
      ],
    ] as const) {
      assert.equal(isDroppedCode(difference, page), isLeftOut, page);
    }
  });

  const SEED = 129;
  const TEXTS = 1500;

  it(`gives what the page shows for each accepted one of ${TEXTS} made-up texts of seed ${SEED}`, (t) => {
    const made = new MadeUp(SEED);
    const different: string[] = [];
    let accepted = 0;
    for (let n = 0; n < TEXTS; n += 1) {
      const base = made.word(numbered(VALID, /^### /));
      const start = made.chance(0.1) ? made.withTail(base) : base;
      const text = start.replace(/### .*\n/g, (heading) => {
        if (!made.chance(0.3)) return heading;
        const lines = made.lines("### Out of scope\nW");
        // Each criterion has to say how to check it.
        return heading === "### Done when\n"
          ? `${heading}${lines.replace(/w\d+/g, "$& — check: $&")}\n`
          : `${heading}${lines}\n`;
      });
      const { draft } = read(text);
      if (draft === null || UNDERLINED_MARKS.test(text)) continue;
      if (text !== base) accepted += 1;
      const difference = firstDifference(given(draft), text);
      if (difference === null || isDroppedCode(difference, text)) continue;
      different.push(`${n}: ${difference}\n${text}`);
    }
    t.diagnostic(
      `seed ${SEED}: ${accepted} changed ones of ${TEXTS} texts accepted`,
    );
    assert.equal(different.length, 0, `seed ${SEED}, text ${different[0]}`);
    assert.ok(
      accepted > TEXTS / 10,
      `only ${accepted} changed texts were accepted`,
    );
  });
});

describe("the reader of an item draft on a long text (#110)", () => {
  const SIZE = 131072;
  /** Far above what a reading takes (about a second for thousands of problems). */
  const BOUND_MS = 10000;
  const fill = (text: string) => text.repeat(Math.ceil(SIZE / text.length));
  /** Each text with the line it stands under, or null for the whole file. */
  const SHAPES: [under: string | null, text: string][] = [
    [null, fill("\n")],
    [null, fill("---\n")],
    [null, `# Stop: question\n${fill("- Question: a\n")}`],
    [null, `# Item: a\n${fill("## Issue\n")}`],
    ["## Coverage", fill("- D1: rejected\n")],
    ["## Coverage", fill("- H1: open\n")],
    ["## Coverage", `- D1: settled, choice${fill(" — quote: ")}`],
    ["## Coverage", `- D1: settled, choice — ${fill(" — quote:")}`],
    ["## Coverage", `- D1: rejected — quote: "${fill('"')}`],
    ["## Coverage", `- D1: open — out of scope:${fill(" ")}x`],
    ["## Issue", fill("### What\n")],
    ["## Issue", fill("### a\n```\n")],
    ["### What", `# ${fill("# ")}x`],
    ["### What", `1.${fill(" ")}x`],
    ["### What", `- ${fill("`")}x\``],
    ["### What", fill("<!--\n")],
    ["### What", fill("<!-- a -->\n### b\n")],
    ["### What", fill("a\n-\n")],
    ["### What", fill("/home/al/")],
    ["### Done when", fill("- a\n")],
    ["### Done when", fill("a\n b\n")],
    ["### Done when", `a\n${fill(" b\n")}`],
    ["### Done when", fill("```\na\n```\n")],
    ["### Done when", `a${fill(" — check:")}`],
    ["### Done when", `${"\n".repeat(SIZE / 2)}${"a".repeat(SIZE / 2)}`],
    ["### Done when", `${fill("-\n")}\n${fill("a")}`],
    ["### What", `${fill("-")}2026-12-12-1-source.md`],
    ["### What", fill("2026-12-12-1-source.md_")],
    ["### What", fill("%20")],
    ["### What", `a ${fill("<!-- ")}`],
    ["### What", fill("<details>")],
    ["### What", fill("a <!-- b\n")],
    ["### What", `${fill("a <!-- b\n")}- c\n-->`],
    ["### What", `${fill("a <!-- b\n- c\n")}-->`],
    ["### What", fill('](a "')],
    ["### What", fill("https://_")],
    ["### What", `${fill("_")}a${fill(" a_")}`],
    ["### What", fill("_a\n")],
    ["### What", fill("](a")],
    ["### What", `${fill("> ")}a`],
  ];

  it(`reads each of ${SHAPES.length} texts of ${SIZE} characters or more within ${BOUND_MS} ms`, () => {
    for (const [under, text] of SHAPES) {
      assert.ok(text.length >= SIZE);
      const file =
        under === null ? text : edit(`${under}\n`, `${under}\n${text}\n`);
      const started = performance.now();
      read(file);
      const took = performance.now() - started;
      assert.ok(
        took < BOUND_MS,
        `${JSON.stringify(text.slice(0, 20))} took ${Math.round(took)} ms`,
      );
    }
  });
});
