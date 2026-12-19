import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stampBlock } from "../src/block.ts";
import { type Part, type Proposal, readProposal } from "../src/proposal.ts";
import {
  firstDifference,
  MadeUp,
  numbered,
  rendered,
  type Shown,
  UNDERLINED_MARKS,
  wordsOf,
} from "./helpers/github-page.ts";

// The reader of a proposal (#109). VALID is the valid file of the issue, as it stands there.

const VALID = `# Proposal: The monthly report as a file

## P1: The monthly report leaves the tool

### Diagnosis
The client says the report cannot be exported. \`src/report.js:41\` builds the rows and only \`src/page.js:12\` reads
them, so nothing writes them to a file.

### Not measured
- U1: how many rows the largest report has — add: the row count of the client's largest report

### Options
- Option A (simplest): a button on the report page downloads the rows shown as one CSV file
- Effect A: the client opens the report in a spreadsheet the same day
- Cost A: about half a day, estimated from one page and one new module
- Lacks A: no PDF and no sending by mail
- Option B: the report is sent as a CSV file by mail on the first day of the month
- Effect B: nobody has to remember the export
- Cost B: about three days, estimated; the mail service was not looked at
- Lacks B: no export of a month in between

### Against doing it
- Against: the table can be copied into a spreadsheet by hand today

### Recommendation
- Recommended: A — because: it gives what was asked for at the lowest cost
- Exit: one-item

### Decisions
- D1: the file holds the rows the page shows, with its filters applied
- D2: the file is named after the month of the report

### Questions
- Q1 (source): does the accounting program read commas or semicolons? — assume: commas

### Message
We can add a download button to the report page. Does your accounting program read commas or semicolons?
`;

const PROPOSAL: Proposal = {
  title: "The monthly report as a file",
  parts: [
    {
      id: "P1",
      title: "The monthly report leaves the tool",
      diagnosis:
        "The client says the report cannot be exported. `src/report.js:41` builds the rows and only `src/page.js:12` reads\nthem, so nothing writes them to a file.",
      notMeasured: [
        {
          id: "U1",
          what: "how many rows the largest report has",
          add: "the row count of the client's largest report",
        },
      ],
      options: [
        {
          letter: "A",
          simplest: true,
          text: "a button on the report page downloads the rows shown as one CSV file",
          effect: "the client opens the report in a spreadsheet the same day",
          cost: "about half a day, estimated from one page and one new module",
          lacks: "no PDF and no sending by mail",
        },
        {
          letter: "B",
          simplest: false,
          text: "the report is sent as a CSV file by mail on the first day of the month",
          effect: "nobody has to remember the export",
          cost: "about three days, estimated; the mail service was not looked at",
          lacks: "no export of a month in between",
        },
      ],
      against: "the table can be copied into a spreadsheet by hand today",
      recommendation: {
        letter: "A",
        because: "it gives what was asked for at the lowest cost",
        exit: "one-item",
      },
      decisions: [
        {
          id: "D1",
          text: "the file holds the rows the page shows, with its filters applied",
        },
        {
          id: "D2",
          text: "the file is named after the month of the report",
        },
      ],
      questions: [
        {
          id: "Q1",
          to: "source",
          text: "does the accounting program read commas or semicolons?",
          assume: "commas",
        },
      ],
      message:
        "We can add a download button to the report page. Does your accounting program read commas or semicolons?",
    },
  ],
};

/** A second part whose `D`, `Q` and `U` go on after those of VALID. */
const P2 = `
## P2: The report is slow

### Diagnosis
The page reads every row of the year.

### Not measured
- U2: how long the page takes — add: a recording of the page loading

### Options
- Option A: read one month
- Effect A: the page opens at once
- Cost A: one day
- Lacks A: no view of the year
- Option B (simplest): show a spinner
- Effect B: the client sees that it works
- Cost B: one hour
- Lacks B: it stays slow
- Option C: keep the rows in memory
- Effect C: the second visit is fast
- Cost C: two days
- Lacks C: the first visit stays slow

### Against doing it
- Against: the page is opened once a month

### Recommendation
- Recommended: C — because: the year stays in view
- Exit: spec

### Decisions
- D3: the rows are kept for an hour

### Questions
- Q2 (person): may the rows be an hour old?
- Q3 (source): how often is the page opened? — assume: once a day

### Message
How often do you open the page?
`;

function read(text: string) {
  return readProposal(Buffer.from(text));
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

describe("a valid proposal (#109)", () => {
  it("gives the part, its options, the recommendation, the identifiers, the exit and the message", () => {
    assert.deepEqual(read(VALID), { proposal: PROPOSAL, problems: [] });
  });

  it("gives the same with \\r\\n and with winch's block at its start", () => {
    const block = stampBlock(VALID, [
      ["attempt", "1"],
      ["profile", '"default"'],
    ]);
    for (const text of [
      VALID.replaceAll("\n", "\r\n"),
      block,
      block.replaceAll("\n", "\r\n"),
      VALID.trimEnd(),
    ]) {
      assert.deepEqual(read(text), { proposal: PROPOSAL, problems: [] });
    }
  });

  it("gives both parts, with the numbers of D, Q and U going on", () => {
    const { proposal } = read(VALID + P2);
    assert.deepEqual(proposal?.parts[0], PROPOSAL.parts[0]);
    const part = proposal?.parts[1];
    assert.equal(proposal?.parts.length, 2);
    assert.equal(part?.id, "P2");
    assert.deepEqual(
      part?.options.map(({ letter, simplest }) => [letter, simplest]),
      [
        ["A", false],
        ["B", true],
        ["C", false],
      ],
    );
    assert.deepEqual(part?.recommendation, {
      letter: "C",
      because: "the year stays in view",
      exit: "spec",
    });
    assert.deepEqual(
      part?.notMeasured.map(({ id }) => id),
      ["U2"],
    );
    assert.deepEqual(
      part?.decisions.map(({ id }) => id),
      ["D3"],
    );
    assert.deepEqual(part?.questions, [
      { id: "Q2", to: "person", text: "may the rows be an hour old?" },
      {
        id: "Q3",
        to: "source",
        text: "how often is the page opened?",
        assume: "once a day",
      },
    ]);
  });

  it("takes None. where the table allows it", () => {
    let text = VALID;
    for (const [line, heading] of [
      ["- U1: ", "### Not measured"],
      ["- D1: ", "### Decisions"],
      ["- Q1 (", "### Questions"],
      ["We can add", "### Message"],
    ] as const) {
      const lines = text.split("\n");
      const at = lineOf(line, text) - 1;
      const next = lines.indexOf("", at);
      lines.splice(at, next - at, "None.");
      text = lines.join("\n");
      assert.ok(text.includes(`${heading}\nNone.`));
    }
    const part = read(text).proposal?.parts[0];
    assert.deepEqual(
      [part?.notMeasured, part?.decisions, part?.questions, part?.message],
      [[], [], [], null],
    );
  });

  it("takes each exit", () => {
    for (const exit of ["one-item", "spec", "brainstorm", "drop", "postpone"]) {
      const { proposal } = read(edit("- Exit: one-item", `- Exit: ${exit}`));
      assert.equal(proposal?.parts[0]?.recommendation.exit, exit);
    }
  });

  it("reads no heading and no program line in a fenced code block of the diagnosis", () => {
    for (const fence of ["```", "~~~"]) {
      const code = `${fence}\n### Options\n# Title\n## Plan\n##P2: x\n### P2: x\n- D4: a decision\n- Exit: drop\n${fence}`;
      const { proposal, problems } = read(
        edit("them, so nothing", `${code}\nthem, so nothing`),
      );
      assert.deepEqual(problems, []);
      const part = proposal?.parts[0];
      assert.ok(part?.diagnosis.includes(code));
      assert.deepEqual(
        { ...part, diagnosis: "" },
        { ...PROPOSAL.parts[0], diagnosis: "" },
      );
    }
  });

  it("takes headings of level 4 to 6, lists and rules in prose as text", () => {
    const prose =
      "#### What was read\n- a\n- b\n---\n\n---\n---\n```\nx\n```\n---\n###### Where\nC3: not D4: a line";
    const { proposal } = read(edit("them, so nothing", `${prose}\nso nothing`));
    assert.ok(proposal?.parts[0]?.diagnosis.includes(prose));
  });
});

const SECOND_OPTION = /- Option B[\s\S]*?- Lacks B: [^\n]*\n/;
/** Four lines of an option, as a third or a fourth one. */
const option = (letter: string) =>
  ["Option", "Effect", "Cost", "Lacks"]
    .map((word) => `- ${word} ${letter}: x\n`)
    .join("");

/**
 * Each case changes one thing in VALID (or in VALID and P2) and names every problem that follows,
 * each with the start of the line it stands on.
 */
const REFUSED: [name: string, text: string, problems: [string, string][]][] = [
  [
    "a file that does not start with the title",
    edit("# Proposal: The", "# The"),
    [["# The", 'the file does not start with "# Proposal: <title>"']],
  ],
  [
    "a title without text",
    edit("# Proposal: The monthly report as a file", "# Proposal: "),
    [["# Proposal:", 'the file does not start with "# Proposal: <title>"']],
  ],
  [
    "text under the title",
    edit("\n## P1", "Some text.\n\n## P1"),
    [["Some text.", 'not a line of "Proposal": "Some text."']],
  ],
  [
    "text under the heading of a part",
    edit("\n### Diagnosis", "Some text.\n\n### Diagnosis"),
    [["Some text.", 'not a line of "P1": "Some text."']],
  ],
  [
    "sections without a part",
    edit("## P1: The monthly report leaves the tool\n", ""),
    [["# Proposal", 'no part "## P1: <title>"']],
  ],
  [
    "a title and nothing else",
    "# Proposal: The monthly report as a file\n",
    [["# Proposal", 'no part "## P1: <title>"']],
  ],
  [
    "a first part that is not P1",
    edit("## P1:", "## P2:"),
    [["## P2", "expected P1, got P2"]],
  ],
  [
    "a part that skips a number",
    VALID + P2.replace("## P2", "## P3"),
    [["## P3", "expected P2, got P3"]],
  ],
  [
    "an unknown heading of level 3",
    edit("\n### Message", "\n### Notes\nx\n\n### Message"),
    [["### Notes", 'unknown heading "### Notes"']],
  ],
  [
    "an unknown heading of level 1 in prose",
    `${VALID}\n# Appendix\n`,
    [["# Appendix", 'unknown heading "# Appendix"']],
  ],
  [
    "a part without a title",
    VALID.concat("\n## P2:\n"),
    [["## P2:", 'unknown heading "## P2:"']],
  ],
  [
    "a heading with a blank at its end",
    edit("### Message", "### Message "),
    [
      ["## P1", 'section "Message" is missing'],
      ["### Message", 'unknown heading "### Message "'],
    ],
  ],
  [
    "an underlined heading in prose",
    edit("them, so nothing", "The cause\n---\nso nothing"),
    [["The cause", 'unknown heading "The cause"']],
  ],
  [
    "a heading in prose underlined with =",
    edit("them, so nothing", "The cause\n===\nso nothing"),
    [["The cause", 'unknown heading "The cause"']],
  ],
  [
    "a missing section",
    edit(
      "### Against doing it\n- Against: the table can be copied into a spreadsheet by hand today\n\n",
      "",
    ),
    [["## P1", 'section "Against doing it" is missing']],
  ],
  [
    "a section that stands twice",
    edit(
      "\n### Questions",
      "\n### Decisions\n- D3: x\n\n### Questions",
    ).replace("### Decisions\n- D3", "### Decisions\n- D3"),
    [["@second ### Decisions", 'section "Decisions" stands twice']],
  ],
  [
    "a section out of order",
    edit("### Message", "### Moved").replace(
      /(### Decisions[\s\S]*?)(### Questions[\s\S]*?)(### Moved)/,
      "$2$1### Message",
    ),
    [["### Decisions", 'section "Decisions" is out of order']],
  ],
  [
    "an empty diagnosis",
    VALID.replace(/(### Diagnosis\n)[\s\S]*?\n\n/, "$1\n"),
    [["### Diagnosis", 'section "Diagnosis" is empty']],
  ],
  [
    "a diagnosis that is None.",
    VALID.replace(/(### Diagnosis\n)[\s\S]*?\n\n/, "$1None.\n\n"),
    [["### Diagnosis", 'section "Diagnosis" is empty']],
  ],
  [
    "a list without lines",
    VALID.replace(/- U1.*\n/, ""),
    [["### Not measured", 'section "Not measured" is empty']],
  ],
  [
    "an empty message",
    VALID.replace(/We can add.*\n/, ""),
    [["### Message", 'section "Message" is empty']],
  ],
  [
    "a message that says none in another spelling",
    VALID.replace(/We can add.*/, " none "),
    [["### Message", 'section "Message" is empty']],
  ],
  [
    "None. beside a program line",
    edit("- D2: ", "None.\n- D2: "),
    [["None.", '"None." stands beside other lines']],
  ],
  [
    "None. beside a message",
    edit("We can add", "None.\nWe can add"),
    [["None.", '"None." stands beside other lines']],
  ],
  [
    "an unknown line of a program section",
    edit("- D2: ", "Two more:\n- D2: "),
    [["Two more:", 'not a line of "Decisions": "Two more:"']],
  ],
  [
    "an unknown line among the options",
    edit("\n### Against", "Both are small.\n\n### Against"),
    [["Both are small.", 'not a line of "Options": "Both are small."']],
  ],
  [
    "an unknown line beside the argument against doing it",
    edit("\n### Recommendation", "It is cheap.\n\n### Recommendation"),
    [["It is cheap.", 'not a line of "Against doing it": "It is cheap."']],
  ],
  [
    "a program line that goes on in a second line",
    edit("- Exit:", "  and it is quick\n- Exit:"),
    [["  and", 'not a line of "Recommendation": "  and it is quick"']],
  ],
  [
    "a program line of another section",
    edit("- D2: ", "- Exit: drop\n- D2: "),
    [["- Exit: drop", 'not a line of "Decisions": "- Exit: drop"']],
  ],
  [
    "a fence in a program section",
    edit("- D2: the file", "```\n```\n- D2: the file"),
    [
      ["@first ```", 'not a line of "Decisions": "```"'],
      ["@second ```", 'not a line of "Decisions": "```"'],
    ],
  ],
  [
    "a decision without text",
    edit("the file is named after the month of the report", ""),
    [["- D2: ", 'not a line of "Decisions": "- D2: "']],
  ],
  [
    "a separator that stands twice",
    edit("— add: the row", "— add: a — add: the row"),
    [
      [
        "- U1",
        'not a line of "Not measured": "- U1: how many rows the largest report has — add: a — add: the row count of the client\'s largest report"',
      ],
    ],
  ],
  [
    "a question whose separator stands twice",
    edit("— assume: commas", "— assume: a — assume: commas"),
    [
      [
        "- Q1",
        'not a line of "Questions": "- Q1 (source): does the accounting program read commas or semicolons? — assume: a — assume: commas"',
      ],
    ],
  ],
  [
    "a recommendation whose separator stands twice",
    VALID.replace(/(- Recommended: A).*/, "$1 — because: a — because: b"),
    [
      [
        "- Recommended",
        'not a line of "Recommendation": "- Recommended: A — because: a — because: b"',
      ],
    ],
  ],
  [
    "a separator without text before it",
    edit("how many rows the largest report has", ""),
    [
      [
        "- U1",
        'not a line of "Not measured": "- U1:  — add: the row count of the client\'s largest report"',
      ],
    ],
  ],
  [
    "a question to the person with an answer",
    edit("- Q1 (source): does", "- Q1 (person): does"),
    [
      [
        "- Q1",
        'not a line of "Questions": "- Q1 (person): does the accounting program read commas or semicolons? — assume: commas"',
      ],
    ],
  ],
  [
    "a question to the person that ends with the separator",
    VALID.replace(/- Q1.*/, "- Q1 (person): which rows? — assume:"),
    [
      [
        "- Q1",
        'not a line of "Questions": "- Q1 (person): which rows? — assume:"',
      ],
    ],
  ],
  [
    "a question to the source without a question",
    edit("does the accounting program read commas or semicolons?", ""),
    [["- Q1", 'not a line of "Questions": "- Q1 (source):  — assume: commas"']],
  ],
  [
    "a program line in prose",
    edit("them, so nothing", "- D4: a file\nso nothing"),
    [
      [
        "- D4",
        '"- D4: a file" looks like a line of "Decisions", but stands in prose',
      ],
    ],
  ],
  [
    "one option",
    VALID.replace(SECOND_OPTION, ""),
    [["### Options", "P1 has 1 options; it needs two or three"]],
  ],
  [
    "four options",
    edit("\n### Against", `${option("C")}${option("D")}\n### Against`),
    [["### Options", "P1 has 4 options; it needs two or three"]],
  ],
  [
    "a third option that is not C",
    edit("\n### Against", `${option("D")}\n### Against`),
    [["- Option D", "expected option C, got D"]],
  ],
  [
    "a line of another option",
    edit("- Cost B:", "- Cost A:").replace(
      "- Cost A: about three",
      "- Cost A: 3",
    ),
    [["- Cost A: 3", "expected option B, got A"]],
  ],
  [
    "an option without its effect",
    VALID.replace(/- Effect A.*\n/, ""),
    [["- Option A", "option A has no Effect line"]],
  ],
  [
    "an option without its cost",
    VALID.replace(/- Cost B.*\n/, ""),
    [["- Option B", "option B has no Cost line"]],
  ],
  [
    "an option without what it lacks",
    VALID.replace(/- Lacks B.*\n/, ""),
    [["- Option B", "option B has no Lacks line"]],
  ],
  [
    "an option's line without text",
    VALID.replace(/- Cost B.*/, "- Cost B: "),
    [
      ["- Option B", "option B has no Cost line"],
      ["- Cost B", 'not a line of "Options": "- Cost B: "'],
    ],
  ],
  [
    "an option's line above the first option",
    edit("- Option A", "- Cost C: x\n- Option A"),
    [["- Cost C", 'not a line of "Options": "- Cost C: x"']],
  ],
  [
    "a fourth option of another shape",
    edit(
      "\n### Against",
      `${option("C")}- Option D\n- Cost D: x\n\n### Against`,
    ),
    [
      ["### Options", "P1 has 4 options; it needs two or three"],
      ["- Option D", 'not a line of "Options": "- Option D"'],
    ],
  ],
  [
    "lines of an option in another order",
    VALID.replace(/(- Cost A.*\n)(- Lacks A.*\n)/, "$2- Cost A: x\n"),
    [["- Cost A", 'not a line of "Options": "- Cost A: x"']],
  ],
  [
    "a second line of one kind for an option",
    edit("- Lacks A", "- Cost A: x\n- Lacks A"),
    [["- Cost A: x", 'not a line of "Options": "- Cost A: x"']],
  ],
  [
    "no simplest option",
    edit(" (simplest)", ""),
    [["### Options", "no option of P1 is marked (simplest)"]],
  ],
  [
    "two simplest options",
    edit("- Option B:", "- Option B (simplest):"),
    [["### Options", "2 options of P1 are marked (simplest)"]],
  ],
  [
    "no argument against doing it",
    VALID.replace(/- Against:.*\n/, ""),
    [
      ["### Against", 'section "Against doing it" is empty'],
      ["### Against", "no argument against doing it"],
    ],
  ],
  [
    "a second argument against doing it",
    edit("\n### Recommendation", "- Against: x\n\n### Recommendation"),
    [["- Against: x", "a second argument against doing it"]],
  ],
  [
    "no recommendation",
    VALID.replace(/- Recommended:.*\n/, ""),
    [["### Recommendation", "no recommendation"]],
  ],
  [
    "a second recommendation",
    edit("- Exit:", "- Recommended: B — because: x\n- Exit:"),
    [["- Recommended: B", "a second recommendation"]],
  ],
  [
    "two letters in one recommendation",
    edit(
      "- Recommended: A — because: it",
      "- Recommended: A or B — because: it",
    ),
    [
      [
        "- Recommended",
        'not a line of "Recommendation": "- Recommended: A or B — because: it gives what was asked for at the lowest cost"',
      ],
    ],
  ],
  [
    "a recommendation of an option the part does not have",
    edit("- Recommended: A", "- Recommended: C"),
    [
      [
        "- Recommended",
        "the recommendation names option C, which P1 does not have",
      ],
    ],
  ],
  [
    "a recommendation without the separator",
    VALID.replace(/(- Recommended: A).*/, "$1"),
    [["- Recommended", "the recommendation gives no reason"]],
  ],
  [
    "a recommendation without text after the separator",
    edit("it gives what was asked for at the lowest cost", ""),
    [["- Recommended", "the recommendation gives no reason"]],
  ],
  [
    "no exit",
    edit("- Exit: one-item\n", ""),
    [["### Recommendation", "no exit"]],
  ],
  [
    "a second exit",
    edit("- Exit: one-item\n", "- Exit: one-item\n- Exit: drop\n"),
    [["- Exit: drop", "a second exit"]],
  ],
  [
    "an exit that is none",
    edit("- Exit: one-item", "- Exit: later"),
    [
      [
        "- Exit",
        '"later" is not an exit: use one-item, spec, brainstorm, drop or postpone',
      ],
    ],
  ],
  [
    "an exit before the recommendation",
    VALID.replace(/(- Recommended.*\n)(- Exit.*\n)/, "$2$1"),
    [["- Exit", 'not a line of "Recommendation": "- Exit: one-item"']],
  ],
  [
    "a decision that skips a number",
    edit("- D2:", "- D3:"),
    [["- D3", "expected D2, got D3"]],
  ],
  [
    "one wrong number once, going on from it",
    edit("- D2: the file is named", "- D3: x\n- D4: the file is named"),
    [["- D3", "expected D2, got D3"]],
  ],
  [
    "a number with a zero before it",
    edit("- D1:", "- D01:"),
    [["- D01", "expected D1, got D01"]],
  ],
  [
    "a question that does not start at 1",
    edit("- Q1 (", "- Q2 ("),
    [["- Q2", "expected Q1, got Q2"]],
  ],
  [
    "a U that does not start at 1",
    edit("- U1:", "- U0:"),
    [["- U0", "expected U1, got U0"]],
  ],
  [
    "numbers that start again in the second part",
    VALID + P2.replace("- D3", "- D1"),
    [["@second - D1", "expected D3, got D1"]],
  ],
  [
    "a U without the separator",
    edit(" — add: the row count of the client's largest report", ""),
    [["- U1", "U1 does not say what to add"]],
  ],
  [
    "a U without text after the separator",
    edit("the row count of the client's largest report", ""),
    [["- U1", "U1 does not say what to add"]],
  ],
  [
    "a question to somebody else",
    edit("- Q1 (source)", "- Q1 (client)"),
    [["- Q1", 'Q1 is for "client": use person or source']],
  ],
  [
    "a question to the source that assumes nothing",
    edit(" — assume: commas", ""),
    [["- Q1", "Q1 is for the source and assumes nothing"]],
  ],
  [
    "a question to the source without a message",
    VALID.replace(/We can add.*/, "None."),
    [["- Q1", "Q1 is for the source, but there is no message"]],
  ],
  [
    "a fenced code block that is not closed, reading on below it",
    edit("them, so nothing", "```\nthem, so nothing").replace(
      " (simplest)",
      "",
    ),
    [
      ["```", "the fenced code block is not closed"],
      ["### Options", "no option of P1 is marked (simplest)"],
    ],
  ],
  [
    "a program line ended by a lone \\r",
    edit("month of the report\n\n### Q", "month of the report\r \n### Q"),
    [
      [
        "- D2",
        'not a line of "Decisions": "- D2: the file is named after the month of the report\r"',
      ],
    ],
  ],
  [
    "an option line of another shape, reading its other lines as its own",
    edit("- Option B: the", "- Option B - the"),
    [
      [
        "- Option B",
        'not a line of "Options": "- Option B - the report is sent as a CSV file by mail on the first day of the month"',
      ],
    ],
  ],
  [
    "options that are empty",
    VALID.replace(/(### Options\n)[\s\S]*?\n\n/, "$1\n"),
    [
      ["### Options", 'section "Options" is empty'],
      ["### Options", "P1 has 0 options; it needs two or three"],
    ],
  ],
];

describe("what the reader of a proposal refuses (#109)", () => {
  for (const [name, text, problems] of REFUSED) {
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
      assert.deepEqual(read(text), { proposal: null, problems: expected });
    });
  }

  it("refuses in prose what starts as a line of any program section, whatever its bullet and indent", () => {
    for (const [line, section] of [
      ["- U2: a", "Not measured"],
      ["- Option C: a", "Options"],
      ["* Option A (simplest): a", "Options"],
      ["- Effect A: a", "Options"],
      ["- Cost A: a", "Options"],
      ["- Lacks A: a", "Options"],
      ["- Against: a", "Against doing it"],
      ["- Recommended: A", "Recommendation"],
      ["+ Exit: drop", "Recommendation"],
      ["  - D3: a", "Decisions"],
      ["- Q2 (person): a", "Questions"],
      ["- Q2: a", "Questions"],
    ]) {
      const text = `${VALID}${line}\n`;
      assert.deepEqual(read(text).problems, [
        `line ${VALID.split("\n").length}: "${line}" looks like a line of "${section}", but stands in prose`,
      ]);
    }
  });

  it("refuses an indented heading and one without a title in prose", () => {
    for (const heading of ["  ## Notes", "   # Notes", "###", "#"]) {
      assert.deepEqual(read(`${VALID}${heading}\n`).problems, [
        `line ${VALID.split("\n").length}: unknown heading "${heading}"`,
      ]);
    }
  });

  const BULLET_BLOCK = "- ```\n  x\n  ```\n";
  /** Two parts with the same text at the end of both diagnoses, and no list in the first part. */
  const inDiagnoses = (text: string) => {
    let file = `${VALID.replace(/- [UDQ]1.*/g, "None.").replace(/- D2.*\n/, "")}${P2}`;
    file = file.replace(/- ([UDQ])([23])/g, (_, kind, n) =>
      kind === "Q" ? `- Q${n - 1}` : `- ${kind}1`,
    );
    for (const end of [
      "so nothing writes them to a file.\n",
      "every row of the year.\n",
    ]) {
      file = edit(end, `${end}${text}`, file);
    }
    return file;
  };
  const inItem = (line: string) =>
    `"${line}" opens a code block on the line of a list item: start the block on a line of its own`;
  const afterBlank = (line: string) =>
    `"${line}" is read as the opening of a code block, but has a blank before it: start the block at the left edge`;
  for (const [name, text, fences] of [
    [
      "a code block on a bullet's own line at the end of both messages",
      `${VALID}${BULLET_BLOCK}${P2}${BULLET_BLOCK}`,
      [`line 38: ${inItem("- ```")}`, `line 40: ${afterBlank("  ```")}`],
    ],
    [
      "a code block on a numbered item's own line at the end of both messages",
      `${VALID}1. \`\`\`csv\n   x\n   \`\`\`\n${P2}1. \`\`\`csv\n   x\n   \`\`\`\n`,
      [`line 38: ${inItem("1. ```csv")}`, `line 40: ${afterBlank("   ```")}`],
    ],
    [
      "a fence left open at the end of both messages",
      `${VALID}\`\`\`\nx\n${P2}\`\`\`\nx\n`,
      [],
    ],
    [
      "a code block on a bullet's own line in both diagnoses",
      inDiagnoses(BULLET_BLOCK),
      [`line 8: ${inItem("- ```")}`, `line 10: ${afterBlank("  ```")}`],
    ],
  ] as const) {
    it(`refuses to read two parts as one over ${name}`, () => {
      assert.deepEqual(read(text).problems, [
        ...fences,
        `line ${lineOf("## P2", text)}: "## P2: The report is slow" looks like the heading of a part, but stands in a fenced code block`,
      ]);
    });
  }

  it("reads the two parts of the diagnoses case without its code blocks", () => {
    assert.equal(read(inDiagnoses("")).proposal?.parts.length, 2);
  });

  /** VALID with a second `### Decisions` between two such blocks in its diagnosis. */
  const hidden = (block: string) =>
    edit(
      "\n### Not measured",
      `\n${block}\n### Decisions\n- D3: x\n\n${block}\n### Not measured`,
    );

  it("refuses a section between two code blocks on a list item's own line, at the first one", () => {
    for (const [open, close] of [
      ["- ```", "  ```"],
      ["  * ````csv", "  ````"],
      ["+ ~~~ `a`", "  ~~~"],
      ["10) ~~~", "   ~~~"],
    ] as const) {
      assert.deepEqual(read(hidden(`${open}\n    x\n${close}\n`)).problems, [
        `line 9: ${inItem(open)}`,
        `line 11: ${afterBlank(close)}`,
      ]);
    }
  });

  it("refuses a section between two code blocks that a list item holds, at the line read as the first opening", () => {
    for (const [block, n, line] of [
      ["- a\n    ```\n    x\n  ```\n", 12, "  ```"],
      ["1. a\n    ~~~\n    x\n   ~~~\n", 12, "   ~~~"],
      ["- a\n\t```\n\tx\n  ```\n", 12, "  ```"],
      ["- a\n  ```\n  x\n    ```\n", 10, "  ```"],
      ["- a\n  ```\n  x\n", 10, "  ```"],
      ["- - ```\n    x\n  ```\n", 11, "  ```"],
    ] as const) {
      assert.deepEqual(read(hidden(block)).problems, [
        `line ${n}: ${afterBlank(line)}`,
      ]);
    }
  });

  it("refuses a code block behind a tab or with its mark again on a list item's line", () => {
    for (const line of ["-\t```", "- ~~~ a ~~~"]) {
      const n = VALID.split("\n").length;
      assert.deepEqual(read(`${VALID}${line}\n`).problems, [
        `line ${n}: ${inItem(line)}`,
      ]);
    }
  });

  it("refuses a code block that opens after a blank in the message", () => {
    const n = VALID.split("\n").length;
    assert.deepEqual(read(`${VALID} \`\`\`\nx\n\`\`\`\n`).problems, [
      `line ${n}: ${afterBlank(" ```")}`,
    ]);
  });

  it("takes a code block that closes after a blank, and text that looks like a block in a list item", () => {
    const prose =
      "#### A heading\n---\nIn C# and\n~~~ sh\n- ```\n  ```\n  ~~~\n- ```a``` in a line\n- ~~old~~ new\n- ``\n-```";
    const { proposal } = read(edit("them, so nothing", `${prose}\nso nothing`));
    assert.ok(proposal?.parts[0]?.diagnosis.includes(prose));
  });

  it("refuses an indented heading of a part in a closed code block", () => {
    const text = edit("them, so", "```\n   ##  P7\n```\nthem, so");
    assert.deepEqual(read(text).problems, [
      `line ${lineOf("   ##", text)}: "   ##  P7" looks like the heading of a part, but stands in a fenced code block`,
    ]);
  });

  const TAG = (tag: string) =>
    `"${tag}" is a tag, which GitHub does not show: write it in backticks on one line, or leave it out`;
  const HIDES = (what: string) =>
    `"${what}" can hide what stands behind it on GitHub: leave it out, or write it in backticks on one line`;
  const WIDE =
    "the row has more cells than the head of its table, and GitHub drops the rest: write `\\|` for a `|` inside a cell";
  /** VALID with `text` at the start of its diagnosis, whose first line is line 6. */
  const inDiagnosis = (text: string) =>
    edit("### Diagnosis\n", `### Diagnosis\n${text}\n`);

  it("refuses a section between two fences in raw HTML, at the HTML (#129)", () => {
    for (const [open, close, ...expected] of [
      ["<!--", "-->", [9, HIDES("<!--")]],
      [
        "<details>",
        "</details>",
        [9, TAG("<details>")],
        [18, TAG("</details>")],
      ],
    ] as const) {
      const { problems } = read(hidden(`${open}\n\`\`\`\n${close}\n`));
      assert.deepEqual(
        problems,
        expected.map(([n, reason]) => `line ${n}: ${reason}`),
      );
    }
  });

  it("refuses each tag in prose, at its line (#129)", () => {
    for (const [prose, tag, n = 6] of [
      ["the file is named <month>.csv", "<month>"],
      ["winch publish <item-ref> writes", "<item-ref>"],
      ["an Array<Row> of rows", "<Row>"],
      ["a List<List<int>> of rows", "<int>"],
      ["a <month > b", "<month >"],
      ["a <month/> b", "<month/>"],
      ["a <foo bar> b", "<foo bar>"],
      ["a <a b=\"c>\" d='e' f=g h> i", "<a b=\"c>\" d='e' f=g h>"],
      ["a </nosuch> b", "</nosuch>"],
      ["a <br> b", "<br>"],
      ['<div class="a">', '<div class="a">'],
      ["a <month\nname> b", "<month name>"],
      ["> a <month\n> name> b", "<month name>"],
      ["- > a <month\n  > name> b", "<month name>"],
      ["a\nb <month>", "<month>", 7],
      ["a \\\\<month> b", "<month>"],
      ["- a\n  - <month> b", "<month>", 7],
      ["#### a <month>", "<month>"],
      ["| a |\n| - |\n| <month> |", "<month>", 8],
      ["`a` <month> `b`", "<month>"],
      ["a `b\nc` <month> `d", "<month>", 7],
      ["<div a", "<div"],
      ["- a\n- </details b", "</details", 7],
      ["<pre a", "<pre"],
    ] as const) {
      assert.deepEqual(
        read(inDiagnosis(`${prose}\n`)).problems,
        [`line ${n}: ${TAG(tag)}`],
        prose,
      );
    }
  });

  it("names each tag of a line once (#129)", () => {
    assert.deepEqual(read(inDiagnosis("<b>a</b> <b>c</b>\n")).problems, [
      `line 6: ${TAG("<b>")}`,
      `line 6: ${TAG("</b>")}`,
    ]);
  });

  it("refuses a tag in the title, in a heading and in each program line (#129)", () => {
    for (const [from, to, start] of [
      ["as a file\n", "as a <month> file\n", "# Proposal"],
      ["leaves the tool\n", "leaves the <month> tool\n", "## P1"],
      ["- U1: how", "- U1: <month> how", "- U1"],
      ["(simplest): a button", "(simplest): <month> a button", "- Option A"],
      ["- Effect A: the", "- Effect A: the <month>", "- Effect A"],
      ["- Against: the", "- Against: the <month>", "- Against"],
      ["because: it", "because: <month> it", "- Recommended"],
      ["its filters applied\n", "its <month> filters\n", "- D1"],
      ["(source): does", "(source): <month> does", "- Q1"],
      ["We can add", "We <month> can add", "We"],
    ] as const) {
      const text = edit(from, to);
      assert.deepEqual(read(text).problems, [
        `line ${lineOf(start, text)}: ${TAG("<month>")}`,
      ]);
    }
  });

  it("takes what looks like a tag and is shown on GitHub (#129)", () => {
    for (const prose of [
      "`<month>`, `` ` <month> `` and `Array<Row>`",
      "```html\n<month>\n<div>\n```",
      "<https://example.com/a> and <a@example.com>",
      "a < b, x > y, 1 < 2 > 0, a <> b and a < month> b",
      "Map<string, number> and <month,year>",
      "<a_b>, <a.b>, <x:y>, <1st>, <name|id>, <path/to>, <$x> and <ą>",
      "<month b=>, <foo=bar> and <month",
      "a \\<month> b and &lt;month>",
      "> a <month\n> and b",
      "<divan a",
      "a <div b",
      "| a |\n| - |\n| `<month>` |",
    ]) {
      const { problems, proposal } = read(inDiagnosis(`${prose}\n`));
      assert.deepEqual(problems, [], prose);
      assert.ok(proposal?.parts[0]?.diagnosis.startsWith(prose));
    }
  });

  it("refuses a row with more cells than the head of its table (#129)", () => {
    for (const [prose, n] of [
      ["| step | command |\n| --- | --- |\n| list | `cat a | grep b` |", 8],
      ["| a |\n| - |\n| b |\n| c | d |", 9],
      ["a | b\n:-: | -\nc | d | e", 8],
      ["text\n| a |\n| - |\n| b | c |", 9],
      ["- | a |\n  | - |\n  | b | c |", 8],
      ["> | a |\n> | - |\n> | b | c |", 8],
      ["- > | a |\n  > | - |\n  > | b | c |", 8],
      ["| a \\| b |\n| - |\n| b | c |", 8],
    ] as const) {
      assert.deepEqual(
        read(inDiagnosis(`${prose}\n`)).problems,
        [`line ${n}: ${WIDE}`],
        prose,
      );
    }
  });

  it("takes a row with no more cells than the head, and a | in no table (#129)", () => {
    for (const prose of [
      "| step | command |\n| --- | --- |\n| list | `cat a \\| grep b` |",
      "| a | b |\n| - | - |\n| c |\n| d | e",
      "`cat a | grep b | sort`",
      "a | b\nc | d | e",
      "| a | b |\n| - |\n| c | d | e |",
      "| a |\n| - |\n\nb | c | d",
      "| a |\n| b |\n| c | d |",
      "> | a |\n> | - |\nb | c",
      "- | a |\n  | - |\nb | c",
    ]) {
      assert.deepEqual(read(inDiagnosis(`${prose}\n`)).problems, [], prose);
    }
  });

  it("pairs a code span within a cell (#129)", () => {
    for (const [prose, reasons] of [
      ["| a | b |\n| - | - |\n| `x | <!-- a --> |`", [HIDES("<!--"), WIDE]],
      ["| a | b |\n| - | - |\n| `x | <!-- a -->` |", [HIDES("<!--")]],
      ["| a | b |\n| - | - |\n| `x | <month>` |", [TAG("<month>")]],
    ] as const) {
      assert.deepEqual(
        read(inDiagnosis(`${prose}\n`)).problems,
        reasons.map((reason) => `line 8: ${reason}`),
        prose,
      );
    }
  });

  it("refuses what can hide text on GitHub, in prose in any place (#129)", () => {
    for (const [line, what] of [
      ["<!-- a -->", "<!--"],
      ["- <!--", "<!--"],
      ["> <!--", "<!--"],
      ["1. <!--", "<!--"],
      ["a <!-- b", "<!--"],
      ["<?php", "<?"],
      ["<![CDATA[", "<!"],
      ["<!X", "<!"],
      ["a <? b", "<?"],
      ["a <! b", "<!"],
      ["`a <!-- b", "<!--"],
      ["`a` <!-- `b`", "<!--"],
      ["\\` <!-- `", "<!--"],
      ["\\` <!-- ``", "<!--"],
      ["`` <!-- `", "<!--"],
    ] as const) {
      assert.deepEqual(
        read(inDiagnosis(`${line}\n`)).problems,
        [`line 6: ${HIDES(what)}`],
        line,
      );
    }
  });

  it("refuses it in the title, in a heading and in a program line (#129)", () => {
    for (const [from, to, start] of [
      ["as a file\n", "as a file <!-- a -->\n", "# Proposal"],
      ["leaves the tool\n", "leaves the tool <!-- a -->\n", "## P1"],
      ["its filters applied\n", "its <!-- and no data -->\n", "- D1"],
      ["- Exit: one-item", "- Exit: one-item <!-- a -->", "- Exit"],
    ] as const) {
      const text = edit(from, to);
      const { problems } = read(text);
      assert.equal(
        problems[0],
        `line ${lineOf(start, text)}: ${HIDES("<!--")}`,
      );
      assert.equal(problems.length, start === "- Exit" ? 2 : 1);
    }
  });

  it("refuses it behind a code span that the line above or below belongs to (#129)", () => {
    for (const [text, n] of [
      ["a `b\nc` <!-- `d", 7],
      ["> a `b\n> c` <!-- `d`", 7],
      ["- a `b\n- c` <!-- d", 7],
      ["1.  a `b\n    <!-- c` d", 7],
    ] as const) {
      assert.deepEqual(
        read(inDiagnosis(`${text}\n`)).problems,
        [`line ${n}: ${HIDES("<!--")}`],
        text,
      );
    }
  });

  it("takes the same characters in a code span and in a code block (#129)", () => {
    const code = "```html\n<!-- a\n<details>\n<?php\n<!X\n```";
    const spans =
      "`<!--`, `` ` <details> ``, `<?` and `<!X`\n- a ` here\n- `<!--` there";
    const text = edit(
      "its filters applied",
      "`<!-- a -->` left out",
      inDiagnosis(`${code}\n${spans}\n`),
    );
    const { problems, proposal } = read(text);
    assert.deepEqual(problems, []);
    assert.ok(proposal?.parts[0]?.diagnosis.startsWith(`${code}\n${spans}`));
    assert.equal(
      proposal?.parts[0]?.decisions[0]?.text,
      "the file holds the rows the page shows, with `<!-- a -->` left out",
    );
  });

  it("takes code below a stray backtick in another paragraph of a quote, or another row (#129)", () => {
    for (const prose of [
      "> a ` b\n>\n> `<!--` c",
      "| a |\n| - |\n| b ` c |\n| `<!--` |",
      "| a ` b |\n| - |\n| `<!--` |",
    ]) {
      assert.deepEqual(read(inDiagnosis(`${prose}\n`)).problems, [], prose);
    }
  });

  it("refuses a line that looks like a list item but goes on with the text above --- (#129)", () => {
    for (const [prose, n] of [
      ["See step\n2. below\n---", 7],
      ["See step\n2) below\n===", 7],
      ["See step\n2. below\n3. more\n---", 8],
      ["See step\n*\n---", 7],
      ["See step\n1.\n---", 7],
      ["1. a\n***\ntext\n2. b\n---", 9],
      ["-\ntext\n2. b\n---", 8],
      ["- a\n    ```\ntext\n2. b\n---", 9],
      ["a\n| - | - |\n2. b\n---", 8],
      ["1.\n    ```\n   b\ntext\n*\n---", 10],
      ["2. a\n    ```\n   b\ntext\n2. c\n---", 10],
      ["- a\n\ntext\n2. b\n---", 9],
      ["1. a\n\n  text\n2. b\n---", 9],
      ["- a\n#### b\ntext\n2. c\n---", 9],
      ["1.\tfirst\n\n   more\n2. second\n---", 9],
      ["- a\n> b\n\n  text\n2. c\n---", 10],
      ["See step\n    ```\n2. below\n---", 8],
      ["1. a\n\ntext\n\n   more\n2. b\n---", 11],
      ["> ```\n> x\n> ```\ntext\n2. b\n---", 10],
      ["> # a\ntext\n2. b\n---", 8],
      ["> ***\ntext\n2. b\n---", 8],
      [">     a\ntext\n2. b\n---", 8],
      ["> | a |\n> | - |\ntext\n2. b\n---", 9],
      ["| a |\n| - |\n2. b\n---", 8],
    ] as const) {
      const line = prose.split("\n")[n - 6];
      assert.deepEqual(
        read(inDiagnosis(`${prose}\n`)).problems,
        [`line ${n}: unknown heading "${line}"`],
        prose,
      );
    }
  });

  it("takes a list above a rule (#129)", () => {
    for (const prose of [
      "1. a\n2. b\n---",
      "See step\n1. below\n---",
      "See step\n- below\n---",
      "1. first\n   more\n2. second\n---",
      "1. first\nmore\n2. second\n---",
      "1. first\n\n   more\n2. second\n---",
      "1.\tfirst\n\n    more\n2. second\n---",
      "> a\n2. b\n---",
      "See step\n\n2. below\n---",
      "2.\n---",
      "---\n2. a\n---",
      "***\n2. a\n---",
      "a\n_ _ _\n---",
      "1. a\n\n       code\n2. b\n---",
      "| a |\n| - |\n- b\n---",
      "10. a\n    ```\n    x\n    ```\n11. b\n---",
    ]) {
      assert.deepEqual(read(inDiagnosis(`${prose}\n`)).problems, [], prose);
    }
  });

  it("refuses bytes that are not UTF-8, at their line", () => {
    const [before, after] = VALID.split("the table can") as [string, string];
    const content = Buffer.concat([
      Buffer.from(before),
      Buffer.from([0xe9]),
      Buffer.from(after),
    ]);
    assert.deepEqual(readProposal(content), {
      proposal: null,
      problems: [
        `line ${lineOf("- Against:", VALID)}: the file is not UTF-8 text`,
      ],
    });
    assert.deepEqual(readProposal(Buffer.from([0x61, 0x0a, 0xe9])).problems, [
      "line 2: the file is not UTF-8 text",
    ]);
  });

  it("refuses a file that starts with a blank line or is empty", () => {
    const title = 'the file does not start with "# Proposal: <title>"';
    assert.deepEqual(read(`\n${VALID}`).problems, [`line 1: ${title}`]);
    assert.deepEqual(read("").problems, [
      `line 1: ${title}`,
      'line 1: no part "## P1: <title>"',
    ]);
  });

  it("counts the lines of winch's block", () => {
    const text = edit("- Exit: one-item", "- Exit: later");
    const stamped = stampBlock(text, [["attempt", "1"]]);
    assert.equal(lineOf("- Exit", stamped), lineOf("- Exit", text) + 3);
    for (const file of [stamped, stamped.replaceAll("\n", "\r\n")]) {
      assert.deepEqual(read(file).problems, [
        `line ${lineOf("- Exit", stamped)}: "later" is not an exit: use one-item, spec, brainstorm, drop or postpone`,
      ]);
    }
  });

  it("reports all of three faults, in the order of their lines", () => {
    let text = edit(" — add: the row count of the client's largest report", "");
    text = edit(" (simplest)", "", text);
    // Found first, because the headings are read before the sections.
    text = `${text}\n# Draft\n`;
    assert.deepEqual(read(text).problems, [
      `line ${lineOf("- U1", text)}: U1 does not say what to add`,
      `line ${lineOf("### Options", text)}: no option of P1 is marked (simplest)`,
      `line ${lineOf("# Draft", text)}: unknown heading "# Draft"`,
    ]);
  });
});

/** What the reader gives, in the order and the shapes of the file. */
function given({ title, parts }: Proposal): Shown[] {
  const section = (heading: string, items: string[], text = ""): Shown => ({
    heading: rendered(heading),
    items: items.map(rendered),
    words: wordsOf(text),
  });
  const ofPart = (part: Part): Shown[] => [
    section(`## ${part.id}: ${part.title}`, []),
    section("### Diagnosis", [], part.diagnosis),
    section(
      "### Not measured",
      part.notMeasured.map(
        ({ id, what, add }) => `${id}: ${what} — add: ${add}`,
      ),
    ),
    section(
      "### Options",
      part.options.flatMap(
        ({ letter, simplest, text, effect, cost, lacks }) => [
          `Option ${letter}${simplest ? " (simplest)" : ""}: ${text}`,
          `Effect ${letter}: ${effect}`,
          `Cost ${letter}: ${cost}`,
          `Lacks ${letter}: ${lacks}`,
        ],
      ),
    ),
    section("### Against doing it", [`Against: ${part.against}`]),
    section("### Recommendation", [
      `Recommended: ${part.recommendation.letter} — because: ${part.recommendation.because}`,
      `Exit: ${part.recommendation.exit}`,
    ]),
    section(
      "### Decisions",
      part.decisions.map(({ id, text }) => `${id}: ${text}`),
    ),
    section(
      "### Questions",
      part.questions.map((question) =>
        question.to === "person"
          ? `${question.id} (person): ${question.text}`
          : `${question.id} (source): ${question.text} — assume: ${question.assume}`,
      ),
    ),
    section("### Message", [], part.message ?? ""),
  ];
  return [section(`# Proposal: ${title}`, []), ...parts.flatMap(ofPart)];
}

describe("the reader of a proposal and the page GitHub shows (#129)", () => {
  it("finds what a page shows otherwise than a reader gives it", () => {
    const under = (...items: string[]): Shown[] => [
      { heading: "# a", items, words: ["w1"] },
    ];
    for (const [items, page, difference] of [
      [["D1: b"], "# a\n- D1: b\n\nw1", null],
      [["D1: b"], "# b\n- D1: b\n\nw1", "the reader gives # a, the page # b"],
      [[], "# a\nw1\n\nb\n---", "the reader gives no more, the page ## b"],
      [[], "w1", "the reader gives # a, the page no more"],
      [[], "# a\nw1\n\n- b\n  ---", null],
      [[], "# a\nw1\n\n> # b", null],
      [
        ["D1: b"],
        "# a\nw1",
        "under # a the reader gives D1: b, the page no line",
      ],
      [
        [],
        "# a\nw1\n- Exit: b",
        "under # a the reader gives no line, the page Exit: b",
      ],
      [[], "# a\nw1\n- b\n> - D1: c", null],
      [
        ["D1: b <!-- c -->"],
        "# a\nw1\n- D1: b <!-- c -->",
        "under # a the reader gives D1: b <!-- c -->, the page D1: b",
      ],
      [[], "# a\nw2", "under # a the page does not show w1"],
      [[], "# a\n<!-- b --> w1", null],
      [[], "# a\n<!-- w1 -->", "under # a the page does not show w1"],
      [[], "# a\n- <!--\n\nw1", "under # a the page does not show w1"],
      [[], "# a\n<?b\nw1\n?>", "under # a the page does not show w1"],
      [[], "# a\n<details>\n\nw1", "under # a the page does not show w1"],
      [[], "# a\n<details>\n\nw1\n\n</details>", null],
      [[], "# a\nw1 <w2> w3", null],
    ] as const) {
      assert.equal(firstDifference(under(...items), page), difference, page);
    }
  });

  it("finds what a page shows beyond the whole text a reader gives", () => {
    for (const [whole, page, difference] of [
      [true, "# a\nw1 w2", "under # a the reader does not give w2"],
      [true, "# a\nw1 <!-- w2", "under # a the reader does not give w2"],
      [true, "# a\nw1 <!-- w2 -->", null],
      [false, "# a\nw1 w2", null],
    ] as const) {
      const given = [{ heading: "# a", items: [], words: ["w1"], whole }];
      assert.equal(firstDifference(given, page), difference, page);
    }
  });

  const SEED = 129;
  const TEXTS = 3000;

  it(`gives what the page shows for each accepted one of ${TEXTS} made-up texts of seed ${SEED}`, (t) => {
    const made = new MadeUp(SEED);
    const different: string[] = [];
    let accepted = 0;
    for (let n = 0; n < TEXTS; n += 1) {
      const base = made.word(
        numbered(VALID + P2, /^### (?:Diagnosis|Message)$/),
      );
      let text = base;
      if (made.chance(0.1)) text = made.withTail(text);
      text = text.replace(/### (?:Diagnosis|Message)\n/g, (heading) =>
        made.chance(0.4)
          ? `${heading}${made.lines("### Decisions\n- D3: W")}\n`
          : heading,
      );
      const { proposal } = read(text);
      if (proposal === null || UNDERLINED_MARKS.test(text)) continue;
      if (text !== base) accepted += 1;
      const difference = firstDifference(given(proposal), text);
      if (difference !== null) different.push(`${n}: ${difference}\n${text}`);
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

describe("the reader of a proposal on a long text (#109)", () => {
  const SIZE = 131072;
  /** Far above what a reading takes (tenths of a second), far below what a quadratic one takes. */
  const BOUND_MS = 3000;
  const fill = (text: string) => text.repeat(Math.ceil(SIZE / text.length));
  /** Each text with the section it stands in, or null for the start of the file. */
  const SHAPES: [section: string | null, text: string][] = [
    [null, fill("\n")],
    [null, fill("---\n")],
    [null, fill("## P1: a\n### Diagnosis\n")],
    ["Diagnosis", `# ${fill("# ")}x`],
    ["Diagnosis", `${fill(" ")}x`],
    ["Diagnosis", `${fill("`")}x\n${fill("`")}x`],
    ["Diagnosis", `a\n${fill("-")}x`],
    ["Diagnosis", `- Q1 (${fill("(")}`],
    ["Diagnosis", fill("a\n-\n")],
    ["Diagnosis", fill("```\na\n~~~\n")],
    ["Diagnosis", fill("### Message\n")],
    [
      "Diagnosis",
      Array.from({ length: 520 }, (_, n) => "`".repeat(523 - n)).join("\n"),
    ],
    ["Diagnosis", fill("<div>\n```\n\n")],
    ["Diagnosis", fill("<a b ")],
    ["Diagnosis", fill("<a b='")],
    ["Diagnosis", fill("<a\n")],
    ["Diagnosis", `<a b="${fill("c ")}`],
    ["Diagnosis", `| a |\n| - |\n${fill("|")}`],
    ["Diagnosis", `a |\n-${fill(" ")}x`],
    ["Diagnosis", `| a |\n| - |\n${fill("b | c\n")}`],
    ["Diagnosis", fill("<!-- ")],
    ["Diagnosis", fill("a `b`` <a ")],
    ["Diagnosis", `<a${fill(" ")}`],
    ["Diagnosis", fill("> ")],
    ["Diagnosis", fill("2. a\n")],
    ["Not measured", `- U1: a${fill(" — add: ")}`],
    ["Not measured", `- U1: a${fill(" — add:")}x`],
    ["Not measured", fill("None.\n")],
    ["Options", fill("- Option A (simplest): a\n")],
    ["Options", fill("- Cost A: a\n")],
    ["Against doing it", fill("- Against: a\n")],
    ["Recommendation", `- Recommended: A${fill(" ")}x`],
    ["Recommendation", fill("- Recommended: A\n- Exit: a\n")],
    ["Decisions", `- D1:${fill(" ")}`],
    ["Decisions", fill("- D1: a\n")],
    ["Questions", `- Q1 ${fill("(")}`],
    ["Questions", `- Q1 (source): a${fill(" — assume:")}`],
  ];

  it(`reads each of ${SHAPES.length} texts of ${SIZE} characters or more within ${BOUND_MS} ms`, () => {
    for (const [section, text] of SHAPES) {
      assert.ok(text.length >= SIZE);
      const heading = `### ${section}\n`;
      const file =
        section === null ? text : edit(heading, `${heading}${text}\n`);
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
