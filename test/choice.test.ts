import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { stampBlock } from "../src/block.ts";
import {
  type Choice,
  ChoiceError,
  type ChoiceInput,
  makeChoice,
  readChoice,
} from "../src/choice.ts";

// The choice (#111): a letter and the person's words.

const FILE = "2026-12-12-2-proposal.md";
const OLDER = "2026-12-11-1-proposal.md";
const AT = new Date("2026-12-12T19:42:00.000Z");

/** One part of a proposal, with two options or three. */
function part(
  id: string,
  options: string,
  recommended: string,
  exit: string,
): string {
  const lines = [...options].map(
    (letter, index) =>
      `- Option ${letter}${index === 0 ? " (simplest)" : ""}: way ${letter}
- Effect ${letter}: an effect
- Cost ${letter}: a day
- Lacks ${letter}: the rest
`,
  );
  return `
## ${id}: A part
### Diagnosis
The rows are only shown.
### Not measured
None.
### Options
${lines.join("")}### Against doing it
- Against: it works by hand
### Recommendation
- Recommended: ${recommended} — because: it is enough
- Exit: ${exit}
### Decisions
None.
### Questions
None.
### Message
None.
`;
}

const BY_HAND = `# Proposal: The report as a file\n${part("P1", "AB", "A", "one-item")}`;
const STEP = stampBlock(BY_HAND, [
  ["attempt", "a-7"],
  ["commit", "0".repeat(40)],
]);
const TWO_PARTS = `${STEP}${part("P2", "ABC", "B", "drop")}`;
const REFUSED = BY_HAND.replace("- Exit: one-item", "- Exit: later").replace(
  "# Proposal: The report as a file",
  "# The report",
);

/** What both functions say about `REFUSED`. */
const cannotBeRead = `the proposal ${FILE} cannot be read:
line 1: the file does not start with "# Proposal: <title>"
line 21: "later" is not an exit: use one-item, spec, brainstorm, drop or postpone`;

function input(change: Partial<ChoiceInput> = {}): ChoiceInput {
  return {
    latest: { file: FILE, content: Buffer.from(STEP) },
    seen: FILE,
    part: null,
    letter: "A",
    words: Buffer.alloc(0),
    by: "Ada",
    at: AT,
    ...change,
  };
}

function latest(text: string): Pick<ChoiceInput, "latest"> {
  return { latest: { file: FILE, content: Buffer.from(text) } };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The file a choice of `STEP` gives, with whole lines changed and these words behind it. */
function file(
  changes: Record<string, string> = {},
  words = "",
  proposal = STEP,
): Buffer {
  const lines: Record<string, string> = {
    proposal: `"${FILE}"`,
    "proposal-sha256": sha256(proposal),
    part: "P1",
    option: "A",
    recommended: "A",
    mode: words === "" ? "recommendation" : "choice",
    exit: "one-item",
    by: '"Ada"',
    at: "2026-12-12T19:42:00.000Z",
    made: "step",
    ...changes,
  };
  const block = Object.entries(lines).map(([key, value]) => `${key}: ${value}`);
  return Buffer.from(`---\n${block.join("\n")}\n---\n${words}`);
}

/** The text of `file()` with `from`, which has to stand there, put in another way. */
function edited(from: string, to: string): Buffer {
  const text = file().toString();
  assert.ok(text.includes(from), from);
  return Buffer.from(text.replace(from, () => to));
}

function read(content: Buffer, proposal = STEP): Choice {
  return readChoice(content, (name) => {
    assert.equal(name, FILE);
    return Buffer.from(proposal);
  });
}

function refused(reason: string, run: () => unknown): void {
  assert.throws(run, (error) => {
    assert.ok(error instanceof ChoiceError, String(error));
    assert.equal(error.message, reason);
    return true;
  });
}

function refusesToMake(reason: string, change: Partial<ChoiceInput>): void {
  refused(reason, () => makeChoice(input(change)));
}

function refusesToRead(
  reason: string,
  content: Buffer,
  proposal?: string,
): void {
  refused(reason, () => read(content, proposal));
}

describe("the file of a choice", () => {
  it("is the block with every field in its order and then the words", () => {
    const words = "only managers see the button; commas it is\n";
    const { content } = makeChoice(input({ words: Buffer.from(words) }));
    assert.equal(
      content.toString(),
      `---
proposal: "2026-12-12-2-proposal.md"
proposal-sha256: ${sha256(STEP)}
part: P1
option: A
recommended: A
mode: choice
exit: one-item
by: "Ada"
at: 2026-12-12T19:42:00.000Z
made: step
---
only managers see the button; commas it is
`,
    );
  });

  it("ends after the block when there are no words", () => {
    const { content } = makeChoice(input());
    assert.equal(content.toString(), file().toString());
    assert.equal(content.toString().endsWith("made: step\n---\n"), true);
  });

  it("gives the words back byte for byte", () => {
    for (const words of [
      Buffer.from("she said \"commas\", and 'now'"),
      Buffer.from("one\n---\ntwo\n"),
      Buffer.from("one\r\ntwo\r\n\r\n"),
      Buffer.from("several\nlines\n\nand no final line break"),
      Buffer.from("---\noption: B\n---\nwords behind a block\n"),
      Buffer.from("---\n"),
      Buffer.from("\n---\n"),
      Buffer.from("  blanks at both ends \n\n"),
      Buffer.from("﻿"),
      Buffer.from([0xff, 0x0a, 0x00, 0xc3]),
      Buffer.from([0xff]),
    ]) {
      const { choice, content } = makeChoice(input({ words }));
      const back = read(content);
      assert.equal(back.words.toString("hex"), words.toString("hex"));
      assert.equal(back.mode, "choice");
      assert.deepEqual(back, choice);
    }
  });

  it("keeps any name, and no name breaks the block", () => {
    for (const by of [
      'Ada "the boss" \\ Co',
      "Ada\n---\nmade: by-hand",
      "Ada\r\nBo",
      "Ada Bo Cy\u0085",
      " Žofie 山田 🙂 ",
      "\ud800",
    ]) {
      const words = Buffer.from("commas");
      const { content } = makeChoice(input({ by, words }));
      const back = read(content);
      assert.equal(back.by, by);
      assert.equal(back.words.toString(), "commas");
    }
  });

  it("keeps a proposal's name that has something to escape", () => {
    const bytes = Buffer.from(STEP);
    for (const name of ['the "new" one.md', "one\ntwo.md", "one\u2028two.md"]) {
      const { choice, content } = makeChoice(
        input({ latest: { file: name, content: bytes }, seen: name }),
      );
      const back = readChoice(content, (asked) => {
        assert.equal(asked, name);
        return bytes;
      });
      assert.equal(back.proposal, name);
      assert.deepEqual(back, choice);
    }
  });

  it("gives every field back as the proposal and the person gave it", () => {
    const { choice, content } = makeChoice(
      input({ ...latest(TWO_PARTS), part: "P2", letter: "C" }),
    );
    assert.deepEqual(choice, {
      proposal: FILE,
      proposalSha256: sha256(TWO_PARTS),
      part: "P2",
      option: "C",
      recommended: "B",
      mode: "choice",
      exit: "drop",
      by: "Ada",
      at: "2026-12-12T19:42:00.000Z",
      made: "step",
      words: Buffer.alloc(0),
    });
    assert.deepEqual(read(content, TWO_PARTS), choice);
  });
});

describe("words of one byte", () => {
  const blank = "the words of the choice are blank: give words, or none at all";

  it("are blank for each ASCII white space", () => {
    for (const byte of [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20]) {
      const words = Buffer.from([byte]);
      refusesToMake(blank, { words });
      refusesToRead(blank, file({}, words.toString()));
    }
  });

  it("stay words for a control byte that is no white space", () => {
    for (const byte of [0x00, 0x08, 0x0e, 0x1f, 0x7f]) {
      const words = Buffer.from([byte]);
      const { choice, content } = makeChoice(input({ words }));
      assert.equal(choice.mode, "choice");
      assert.deepEqual(choice.words, words);
      assert.deepEqual(content, file({}, words.toString()));
      assert.deepEqual(read(content), choice);
    }
  });
});

describe("the mode of a choice", () => {
  it("is recommendation for the recommended letter without words", () => {
    assert.equal(makeChoice(input()).choice.mode, "recommendation");
  });

  it("is choice for the recommended letter with words", () => {
    const words = Buffer.from("commas");
    assert.equal(makeChoice(input({ words })).choice.mode, "choice");
  });

  it("is choice for another letter without words", () => {
    assert.equal(makeChoice(input({ letter: "B" })).choice.mode, "choice");
  });
});

describe("who made the proposal", () => {
  const madeOf = (proposal: string): string => {
    const { choice, content } = makeChoice(input(latest(proposal)));
    assert.deepEqual(read(content, proposal), choice);
    const line = content.toString().split("\n").at(-3);
    assert.equal(line, `made: ${choice.made}`);
    return choice.made;
  };

  it("is a step when the block holds an attempt", () => {
    assert.equal(madeOf(STEP), "step");
  });

  it("is a hand when the proposal has no block", () => {
    assert.equal(madeOf(BY_HAND), "by-hand");
  });

  it("is a hand when the block holds no attempt", () => {
    assert.equal(madeOf(stampBlock(BY_HAND, [["topic", "x"]])), "by-hand");
  });

  it("is a hand when the attempt has no value", () => {
    for (const value of ["", "  "]) {
      const proposal = stampBlock(BY_HAND, [["attempt", value]]);
      assert.equal(madeOf(proposal), "by-hand");
    }
  });

  it("is a hand when the attempt is given twice", () => {
    const twice = [
      ["attempt", "a-7"],
      ["attempt", "a-8"],
    ] as const;
    assert.equal(madeOf(stampBlock(BY_HAND, twice)), "by-hand");
  });
});

describe("a choice is not made", () => {
  const isNewer = `you saw ${OLDER}, but ${FILE} is newer: read it and choose again`;
  const whichPart = "the proposal has the parts P1, P2: say which one";
  const nobody = "the choice names nobody: say who chose";
  const blank = "the words of the choice are blank: give words, or none at all";

  it("from a proposal its reader refuses, with every line of the reader", () => {
    refusesToMake(cannotBeRead, latest(REFUSED));
  });

  it("from a proposal older than the latest", () => {
    refusesToMake(isNewer, { seen: OLDER });
  });

  it("without a part when the proposal has several", () => {
    refusesToMake(whichPart, latest(TWO_PARTS));
  });

  it("for a part the proposal does not have", () => {
    refusesToMake("the proposal has no part P3; it has P1, P2", {
      ...latest(TWO_PARTS),
      part: "P3",
    });
    refusesToMake("the proposal has no part p1; it has P1", { part: "p1" });
  });

  it("for a letter the part does not have", () => {
    refusesToMake("P1 has no option C; it has A, B", {
      ...latest(TWO_PARTS),
      part: "P1",
      letter: "C",
    });
    refusesToMake("P1 has no option a; it has A, B", { letter: "a" });
  });

  it("when it names nobody", () => {
    for (const by of ["", " \n"]) refusesToMake(nobody, { by });
  });

  it("with words of blanks alone", () => {
    for (const words of ["  ", "\n", "\r\n", "\t", "\v\f"]) {
      refusesToMake(blank, { words: Buffer.from(words) });
    }
  });

  it("with the first reason alone when several hold", () => {
    const words = Buffer.from(" ");
    const last = { by: "", words };
    const two = latest(TWO_PARTS);
    refusesToMake(cannotBeRead, { ...latest(REFUSED), ...last, seen: OLDER });
    refusesToMake(isNewer, { ...two, ...last, seen: OLDER, letter: "Z" });
    refusesToMake(whichPart, { ...two, ...last, letter: "Z" });
    refusesToMake("the proposal has no part P3; it has P1", {
      ...last,
      part: "P3",
      letter: "Z",
    });
    refusesToMake("P1 has no option Z; it has A, B", { ...last, letter: "Z" });
    refusesToMake(nobody, last);
  });

  it("from a path, which is a fault of the caller", () => {
    for (const name of ["", ".", "..", `topic/${FILE}`, `topic\\${FILE}`]) {
      const content = Buffer.from(STEP);
      assert.throws(
        () => makeChoice(input({ latest: { file: name, content } })),
        (error) =>
          error instanceof Error &&
          !(error instanceof ChoiceError) &&
          error.message === `"${name}" is not a file name`,
      );
    }
  });
});

describe("the file of a choice is refused", () => {
  const noBlock = "the choice does not start with winch's block";
  const contradiction =
    "the choice says mode recommendation, but holds words or another option";
  const changed = `the proposal ${FILE} changed after the choice`;

  it("when it does not start with winch's block", () => {
    const text = file().toString();
    for (const content of [
      "",
      "commas\n",
      text.slice(0, -1),
      text.slice("---\n".length),
      `\n${text}`,
      `﻿${text}`,
      text.replaceAll("\n", "\r\n"),
    ]) {
      refusesToRead(noBlock, Buffer.from(content));
    }
  });

  it("when its block is not UTF-8", () => {
    const text = file({ by: '"Ad\xff"' }).toString();
    refusesToRead(noBlock, Buffer.from(text, "latin1"));
  });

  it("when a field is missing", () => {
    for (const line of file().toString().split("\n").slice(1, -2)) {
      const key = line.slice(0, line.indexOf(":"));
      refusesToRead(`the choice has no ${key}`, edited(`${line}\n`, ""));
    }
    refusesToRead("the choice has no proposal", Buffer.from("---\n---\n"));
  });

  it("when a field is given twice", () => {
    refusesToRead(
      "the choice gives option twice",
      edited("option: A\n", "option: A\noption: B\n"),
    );
  });

  it("when a field is unknown", () => {
    refusesToRead(
      'unknown field "note" in the choice',
      edited("made: step\n", "made: step\nnote: commas\n"),
    );
  });

  it("when a line of the block is no field", () => {
    for (const line of ["commas it is", "made", ""]) {
      refusesToRead(
        `unknown field "${line}" in the choice`,
        edited("made: step\n", `made: step\n${line}\n`),
      );
    }
  });

  it("when a field is out of order", () => {
    refusesToRead(
      "option is out of order in the choice",
      edited("part: P1\noption: A\n", "option: A\npart: P1\n"),
    );
  });

  it("when a value is not what the field asks for", () => {
    const name = "a file name as a JSON string";
    const digits = "64 lower-case hex digits";
    const letter = "A, B or C";
    const person = "a name as a JSON string";
    const moment = "a moment in ISO 8601, UTC";
    const wrong: [string, string, string[]][] = [
      [
        "proposal",
        name,
        [
          FILE,
          '""',
          '".."',
          '"."',
          '"a/b.md"',
          '"a\\\\b.md"',
          "7",
          '"\\u0061"',
        ],
      ],
      [
        "proposal-sha256",
        digits,
        ["", "9f", sha256(STEP).toUpperCase(), `${sha256(STEP)}0`],
      ],
      ["part", "P<n>", ["", "1", "P0", "P01", "p1", "P1 ", "P1\r"]],
      ["option", letter, ["", "D", "a", "A "]],
      ["recommended", letter, ["", "D", "a"]],
      ["mode", "recommendation or choice", ["", "Choice"]],
      [
        "exit",
        "one-item, spec, brainstorm, drop or postpone",
        ["", "later", "one item"],
      ],
      ["by", person, ["Ada", '""', '" "', "7", '"\\u0041da"', '"Ada" ']],
      [
        "at",
        moment,
        ["", "2026-12-12", "2026-02-30T00:00:00.000Z", "2026-12-12T19:42:00Z"],
      ],
      ["made", "step or by-hand", ["", "hand"]],
    ];
    for (const [key, what, values] of wrong) {
      for (const value of values) {
        refusesToRead(
          `${key} of the choice is not ${what}: ${value}`,
          file({ [key]: value }),
        );
      }
    }
  });

  it("when its words are blanks alone", () => {
    for (const mode of ["choice", "recommendation"]) {
      refusesToRead(
        "the words of the choice are blank: give words, or none at all",
        file({ mode }, " \r\n"),
      );
    }
  });

  it("when it says recommendation, but holds words or another option", () => {
    refusesToRead(contradiction, file({ mode: "recommendation" }, "commas"));
    refusesToRead(contradiction, file({ option: "B" }));
  });

  it("when it says choice, but is the recommendation", () => {
    refusesToRead(
      "mode of the choice is not recommendation, as the recommended option without words is: choice",
      file({ mode: "choice" }),
    );
  });

  it("when the proposal changed after it", () => {
    refusesToRead(changed, file(), `${STEP}\n`);
  });

  it("when the proposal changed into one its reader refuses", () => {
    refusesToRead(changed, file(), REFUSED);
  });

  it("when its exit was changed by hand", () => {
    const proposal = STEP.replace("- Exit: one-item", "- Exit: drop");
    assert.equal(
      read(file({ exit: "drop" }, "", proposal), proposal).exit,
      "drop",
    );
    refusesToRead(
      "exit of the choice is not drop, as the proposal has it: one-item",
      file({ exit: "one-item" }, "", proposal),
      proposal,
    );
  });

  it("when another field says what the proposal does not", () => {
    refusesToRead(
      "the proposal has no part P7; it has P1",
      file({ part: "P7" }),
    );
    refusesToRead(
      "P1 has no option C; it has A, B",
      file({ option: "C", mode: "choice" }),
    );
    refusesToRead(
      "recommended of the choice is not A, as the proposal has it: B",
      file({ recommended: "B", mode: "choice" }),
    );
    refusesToRead(
      "made of the choice is not step, as the proposal has it: by-hand",
      file({ made: "by-hand" }),
    );
  });

  it("when the reader of the proposal refuses the unchanged proposal", () => {
    refusesToRead(cannotBeRead, file({}, "", REFUSED), REFUSED);
  });

  it("with the reason of the one who gives the proposal's bytes", () => {
    const missing = new Error("the topic has no such file");
    assert.throws(
      () =>
        readChoice(file(), () => {
          throw missing;
        }),
      (error) => error === missing,
    );
  });

  it("with the first reason alone when several hold", () => {
    refusesToRead(
      'unknown field "note" in the choice',
      edited("part: P1\n", "note: x\nnote: x\n"),
    );
    refusesToRead(
      "the choice gives option twice",
      edited("part: P1\noption: A\n", "option: A\noption: A\n"),
    );
    refusesToRead(
      "the choice has no part",
      edited(
        "part: P1\noption: A\nrecommended: A\n",
        "recommended: A\noption: A\n",
      ),
    );
    refusesToRead(
      "option is out of order in the choice",
      edited("part: P1\noption: A\n", "option: D\npart: P1\n"),
    );
    refusesToRead(
      "option of the choice is not A, B or C: D",
      file({ option: "D", made: "hand", mode: "recommendation" }, " "),
    );
    refusesToRead(contradiction, file({ option: "B" }), BY_HAND);
    refusesToRead(changed, file({ exit: "drop", part: "P7" }), BY_HAND);
  });
});
