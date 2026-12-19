import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRequirements } from "../src/completeness.ts";
import {
  criteriaOf,
  descriptionFields,
  fieldKey,
  isEmptyField,
  linksOf,
  withoutComments,
} from "../src/fields.ts";
import { validateSetup } from "../src/setup.ts";
import { fieldProblems, requirementsText } from "../src/take.ts";
import type { Item } from "../src/tracker/contract.ts";

// What the take reads from a description, as text (src/fields.ts and the parts of src/take.ts
// that are functions of text). test/take.test.ts runs the take itself.

/** The body GitHub writes for an issue form: a `### <label>` heading per field. */
const FORM = `### What

Greet by name.

### Done when

- \`hello\` prints a greeting.
- [ ] \`hello --name Ann\` greets Ann,
  also when the name has spaces.

### Spec / context reference

_No response_
`;

function trackerKeys(yaml: Record<string, unknown> = {}) {
  return validateSetup({ version: 1, tracker: yaml }).tracker;
}

function item(description: string): Item {
  return {
    ref: "5",
    title: "Greet by name",
    description,
    descriptionRevision: "sha256:abc",
    closed: false,
    signals: ["ready"],
  };
}

describe("the fields of a description", () => {
  it("splits the description at ### headings, outside fenced code, with the text of each", () => {
    assert.deepEqual(descriptionFields(FORM), [
      { name: "What", text: "Greet by name." },
      {
        name: "Done when",
        text: "- `hello` prints a greeting.\n- [ ] `hello --name Ann` greets Ann,\n  also when the name has spaces.",
      },
      { name: "Spec / context reference", text: "_No response_" },
    ]);
  });

  it("ends a field at a heading of level 1 to 3 and keeps a heading of level 4 to 6 in its text", () => {
    const text =
      "Intro.\n\n### Done when ###\n\n#### Detail\n- one\n\n## Notes\n\nnot a field\n\n### Out\n\nx";
    assert.deepEqual(descriptionFields(text), [
      { name: "Done when", text: "#### Detail\n- one" },
      { name: "Out", text: "x" },
    ]);
  });

  it("reads no heading inside a fence, and none after a fence that does not close", () => {
    const text =
      "### Done when\n\n- one\n```\n### What\n```\n- two\n\n### Notes\n\n~~~\nopen\n### Later\n";
    assert.deepEqual(
      descriptionFields(text).map((field) => field.name),
      ["Done when", "Notes"],
    );
    assert.match(descriptionFields(text)[0]?.text ?? "", /### What/);
  });

  it("splits at every line ending a Markdown reader knows", () => {
    assert.deepEqual(
      descriptionFields("### A\r\none\r### B\rtwo").map((f) => f.name),
      ["A", "B"],
    );
  });

  it("compares names without letter case and with runs of white space as one space", () => {
    assert.equal(fieldKey("  Done   WHEN "), fieldKey("done when"));
    assert.notEqual(fieldKey("done-when"), fieldKey("done when"));
  });
});

describe("the fields of a description, as rendered (#38, round 1)", () => {
  it("reads no HTML comment: a field holding only one is empty", () => {
    const fields = descriptionFields(
      "### Done when\n\n<!-- list the criteria -->\n\n### Notes\n\n<!--\nTODO\n-->",
    );
    assert.deepEqual(fields, [
      { name: "Done when", text: "" },
      { name: "Notes", text: "" },
    ]);
    assert.ok(fields.every((field) => isEmptyField(field.text)));
    assert.equal(isEmptyField("<!-- TODO -->"), true);
    assert.deepEqual(criteriaOf("<!-- list the criteria -->"), []);
  });

  it("opens no field from a heading inside a comment, and gives no criterion from one", () => {
    assert.deepEqual(
      descriptionFields("<!--\n### Done when\n- draft\n-->\n### What\n\nx"),
      [{ name: "What", text: "x" }],
    );
    assert.deepEqual(
      criteriaOf("- one <!-- not this -->\n<!-- - nor this -->\n- two"),
      ["one", "two"],
    );
  });

  it("runs a comment that never closes to the end when it starts a line, and reads it as text otherwise", () => {
    assert.deepEqual(
      descriptionFields("### What\n\nx\n<!--\n### Done when\n- a"),
      [{ name: "What", text: "x" }],
    );
    assert.deepEqual(criteriaOf("- a <!-- b"), ["a <!-- b"]);
  });

  it("reads a comment marker in a code span or a fence as text", () => {
    assert.deepEqual(criteriaOf("- write `<!--` to open a comment\n- two"), [
      "write `<!--` to open a comment",
      "two",
    ]);
    assert.deepEqual(
      descriptionFields("### A\n\n```\n<!--\n```\n\n### B\n\ny").map(
        (field) => field.name,
      ),
      ["A", "B"],
    );
  });

  it("finds a field holding only an empty fence empty, and makes no criterion of one", () => {
    assert.equal(isEmptyField("```\n```"), true);
    assert.equal(isEmptyField("```js\n\n```\n<!-- x -->"), true);
    assert.equal(isEmptyField("```\nx\n```"), false);
    assert.deepEqual(criteriaOf("```\n```"), []);
    assert.deepEqual(criteriaOf("- a\n\n```\n```\n- b"), ["a", "b"]);
  });

  it("does not end a field at a setext heading: only # headings count", () => {
    assert.deepEqual(descriptionFields("### What\n\nx\n\nNotes\n---\ny"), [
      { name: "What", text: "x\n\nNotes\n---\ny" },
    ]);
  });
});

describe("the criteria of a field", () => {
  it("makes one criterion of each line, without its list marker and task box, in order", () => {
    assert.deepEqual(
      criteriaOf(
        [
          "- first",
          "* second",
          "+ third",
          "1. fourth",
          "2) fifth",
          "- [ ] sixth",
          "- [x] seventh",
          "[X] eighth",
          "ninth, without a marker",
        ].join("\n"),
      ),
      [
        "first",
        "second",
        "third",
        "fourth",
        "fifth",
        "sixth",
        "seventh",
        "eighth",
        "ninth, without a marker",
      ],
    );
  });

  it("joins an indented line to the criterion before it, and not across a blank line", () => {
    assert.deepEqual(
      criteriaOf(
        "- one that goes\n  on over\n\tthree lines\n\n  an indented line after a blank\n- two",
      ),
      [
        "one that goes on over three lines",
        "an indented line after a blank",
        "two",
      ],
    );
  });

  it("gives none for blank lines, a marker or a box alone, and _No response_", () => {
    assert.deepEqual(criteriaOf("\n\n-\n- [ ]\n1.\n"), []);
    assert.deepEqual(criteriaOf("_No response_"), []);
  });

  it("makes each item of an indented or nested list a criterion of its own", () => {
    assert.deepEqual(criteriaOf("  - one\n  - two"), ["one", "two"]);
    assert.deepEqual(
      criteriaOf(
        "- tests pass\n  - unit\n  - integration\n    with a database",
      ),
      ["tests pass", "unit", "integration with a database"],
    );
    assert.deepEqual(criteriaOf("1. one\n   2) two"), ["one", "two"]);
  });

  it("keeps a table's rows and skips its delimiter row and rules", () => {
    assert.deepEqual(
      criteriaOf("| case | result |\n| --- | :-: |\n| a | b |\n\n---\n- c"),
      ["| case | result |", "| a | b |", "c"],
    );
  });

  it("gives a heading inside the field its text, so no criterion is lost", () => {
    assert.deepEqual(
      criteriaOf("#### Speed\n- loads in 2 s\n##### The page is fast ##"),
      ["Speed", "loads in 2 s", "The page is fast"],
    );
  });

  it("makes a fenced block after a blank line a criterion of its own", () => {
    assert.deepEqual(criteriaOf("- prints:\n\n```\nHello\n```"), [
      "prints:",
      "``` Hello ```",
    ]);
  });

  it("keeps a fenced block with the criterion before it", () => {
    assert.deepEqual(
      criteriaOf("- prints:\n```\nHello\n\nWorld\n```\n- two\n```\nalone\n```"),
      ["prints: ``` Hello World ```", "two ``` alone ```"],
    );
  });
});

describe("the links of a description", () => {
  const none = () => false;

  it("finds each kind once, in the order of the description", () => {
    const text = [
      "See [the spec](docs/spec.md) and ![a picture](https://example.invalid/a.png).",
      "Bare: https://example.invalid/one, and <https://example.invalid/two>.",
      "Also www.example.invalid/three and [a ref][r].",
      '<img width="10" src="https://example.invalid/b.png"> <a href="https://example.invalid/c">c</a>',
      "Again: https://example.invalid/one and [same](docs/spec.md).",
      "[![badge](https://example.invalid/badge.svg)](https://example.invalid/ci)",
      "",
      "[r]: https://example.invalid/ref",
    ].join("\n");
    assert.deepEqual(linksOf(text, none), [
      "docs/spec.md",
      "https://example.invalid/a.png",
      "https://example.invalid/one",
      "https://example.invalid/two",
      "www.example.invalid/three",
      "https://example.invalid/b.png",
      "https://example.invalid/c",
      // The link around the badge starts first.
      "https://example.invalid/ci",
      "https://example.invalid/badge.svg",
      "https://example.invalid/ref",
    ]);
  });

  it("drops trailing punctuation and a closing parenthesis the URL does not open", () => {
    assert.deepEqual(
      linksOf(
        "(see https://example.invalid/x_(y)). Or https://example.invalid/z?",
        none,
      ),
      ["https://example.invalid/x_(y)", "https://example.invalid/z"],
    );
  });

  it("counts a code span only as a path the repository holds, and nothing in a fence or a comment", () => {
    const text =
      "Change `src/step.ts`, `src/` and `ready`, not `https://example.invalid/code`.\n<!-- https://example.invalid/hidden -->\n```\nhttps://example.invalid/fenced\n```\n#12 and acme/widgets#3 are references. [here](#part)";
    const paths = new Set(["src/step.ts", "src"]);
    assert.deepEqual(
      linksOf(text, (path) => paths.has(path)),
      ["src/step.ts", "src"],
    );
  });
});

describe("the links of a description: the forms of round 1 (#38)", () => {
  const none = () => false;

  it("finds no link in a bare www. or scheme:// without a host", () => {
    assert.deepEqual(linksOf("See www.! Use https://. Or http://", none), []);
  });

  it("ends a bare URL before a pipe, as a table splits its cells first", () => {
    assert.deepEqual(
      linksOf("|https://example.invalid/a|www.example.invalid/b|", none),
      ["https://example.invalid/a", "www.example.invalid/b"],
    );
  });

  it("reads link text over two lines and with escaped brackets", () => {
    assert.deepEqual(
      linksOf("[the\nguide](docs/spec.md) and [a \\[b\\]](docs/b.md)", none),
      ["docs/spec.md", "docs/b.md"],
    );
    // A blank line ends the paragraph: no link.
    assert.deepEqual(linksOf("[the\n\nguide](docs/spec.md)", none), []);
  });

  it("reads a destination with two levels of parentheses, and on its own line", () => {
    assert.deepEqual(
      linksOf('[a](docs/x(y(z)).md) [b](\n  docs/c.md\n  "title"\n)', none),
      ["docs/x(y(z)).md", "docs/c.md"],
    );
  });

  it("reads a reference definition whose destination is on the next line", () => {
    assert.deepEqual(linksOf("[r]:\n  https://example.invalid/ref", none), [
      "https://example.invalid/ref",
    ]);
  });

  it("keeps the src of an image element used as a link's text", () => {
    assert.deepEqual(
      linksOf(
        '[<img src="docs/logo.png">](https://example.invalid/home)',
        none,
      ),
      ["https://example.invalid/home", "docs/logo.png"],
    );
  });

  it("reads a comment marker inside a code span as code, not as a comment", () => {
    assert.deepEqual(
      linksOf("`<!--` https://example.invalid/seen `-->`", none),
      ["https://example.invalid/seen"],
    );
  });

  it("reads parentheses nested up to 32 deep in a destination, as cmark-gfm does, and no deeper", () => {
    assert.deepEqual(linksOf("[a](docs/x(y(z(w))).md)", none), [
      "docs/x(y(z(w))).md",
    ]);
    const deep = (n: number) => `[a](d${"(".repeat(n)}${")".repeat(n)})`;
    assert.deepEqual(linksOf(deep(32), none), [
      `d${"(".repeat(32)}${")".repeat(32)}`,
    ]);
    assert.deepEqual(linksOf(deep(33), none), []);
  });
});

describe("comments as the renderer reads them (#38, round 2)", () => {
  it("ends an inline comment at its paragraph: one that does not close there is text", () => {
    assert.deepEqual(
      descriptionFields("Note <!-- x\n\n### Done when\n- ok\n\n<!-- y -->"),
      [{ name: "Done when", text: "- ok" }],
    );
  });

  it("finds _No response_ after a comment empty", () => {
    assert.equal(isEmptyField("<!-- todo -->\n_No response_"), true);
    assert.deepEqual(criteriaOf("<!-- todo -->\n_No response_"), []);
  });

  it("starts a criterion of its own after a comment block and after a heading", () => {
    assert.deepEqual(criteriaOf("- first\n<!-- c --> second"), [
      "first",
      "second",
    ]);
    assert.deepEqual(criteriaOf("#### Heading\n  sub"), ["Heading", "sub"]);
  });

  it("reads as documented, not as rendered: a comment inside a list item, and one after an unclosed backtick", () => {
    // docs/architecture.md, "Required fields": both are listed as not read as rendered.
    assert.deepEqual(criteriaOf("- <!--\n  hidden"), ["<!-- hidden"]);
    assert.deepEqual(
      descriptionFields("`\n<!--\n### Done when\n- hidden\n-->`").map(
        (field) => field.name,
      ),
      ["Done when"],
    );
  });
});

describe("the rest of a comment block's line, and an inline comment's paragraph (#169)", () => {
  it("reads the rest of a comment block's line as text: it opens no heading (row A)", () => {
    const fields = descriptionFields(
      "### What\n<!-- c --> ### Done when\n- ok",
    );
    assert.equal(
      fields.find((field) => field.name === "Done when"),
      undefined,
    );
    assert.deepEqual(fields, [{ name: "What", text: "### Done when\n- ok" }]);
  });

  it("reads the rest of a comment block's line as text: it opens no fence (row B)", () => {
    assert.deepEqual(
      descriptionFields("<!-- note --> ```\n### Done when\n- ok"),
      [{ name: "Done when", text: "- ok" }],
    );
  });

  it("ends an inline comment's paragraph at a heading (row F)", () => {
    assert.deepEqual(
      descriptionFields("Note <!-- x\n### Done when\n- ok\n-->"),
      [{ name: "Done when", text: "- ok\n-->" }],
    );
    assert.deepEqual(descriptionFields("Note <!-- x\n### Done when\n- ok"), [
      { name: "Done when", text: "- ok" },
    ]);
  });

  it("ends an inline comment's paragraph at a fence", () => {
    assert.deepEqual(
      descriptionFields("### Done when\nNote <!-- x\n```\n-->\n```\n- ok"),
      [{ name: "Done when", text: "Note <!-- x\n```\n-->\n```\n- ok" }],
    );
    assert.equal(
      withoutComments("a <!-- b\n```\nc\n-->"),
      "a <!-- b\n```\nc\n-->",
    );
  });

  it("gives the rest of a comment block that reads as a heading a criterion of its own", () => {
    assert.deepEqual(criteriaOf("- first\n<!-- c --> ### second"), [
      "first",
      "### second",
    ]);
    assert.deepEqual(criteriaOf("- first\n  <!-- c --> second"), [
      "first",
      "second",
    ]);
    assert.equal(isEmptyField("<!-- c --> ```"), false);
  });

  it("reads the rest of a comment block's line as text for the links too", () => {
    assert.deepEqual(
      linksOf("<!-- c --> ```\n[a](docs/b.md)", () => false),
      ["docs/b.md"],
    );
  });
});

describe("the links of a description: label, backslash line end, title over lines (#169)", () => {
  const none = () => false;

  it("gives no link for the label of a reference definition (row C)", () => {
    assert.deepEqual(linksOf("[<https://a.invalid>]: docs/spec.md", none), [
      "docs/spec.md",
    ]);
  });

  it("does not carry link text over a blank line after a backslash (row D)", () => {
    assert.deepEqual(linksOf("[a\\\n\nb](docs/c.md)", none), []);
  });

  it("reads a definition whose title runs over two lines (row E)", () => {
    assert.deepEqual(linksOf('[docs]: docs/spec.md "line 1\nline 2"', none), [
      "docs/spec.md",
    ]);
  });

  it("gives no link for a definition whose title holds a blank line", () => {
    const text = '[docs]: docs/spec.md "line 1\n\nline 2"';
    assert.deepEqual(linksOf(text, none), []);
  });
});

describe("the links of a description: the forms of round 2 (#38)", () => {
  const none = () => false;

  it("writes no link for a definition with text after its destination, an escaped bracket, or the other element's attribute", () => {
    assert.deepEqual(linksOf("[Note]: see below", none), []);
    assert.deepEqual(linksOf("\\[a](b)", none), []);
    assert.deepEqual(linksOf('<img href="x"> <a src="y">', none), []);
  });

  it("links www. followed by a host without a further period: decided so, GitHub's rendering of it not measured", () => {
    assert.deepEqual(linksOf("See www.a now", none), ["www.a"]);
  });

  it("reads a title with escaped quotes, a > inside a quoted attribute, an escaped bracket in a label and a backslash line break in link text", () => {
    assert.deepEqual(linksOf('[a](b "x \\"y\\"")', none), ["b"]);
    assert.deepEqual(linksOf('<a title="a>b" href="u">u</a>', none), ["u"]);
    assert.deepEqual(linksOf("[a \\[b\\]]: https://example.invalid/r", none), [
      "https://example.invalid/r",
    ]);
    assert.deepEqual(linksOf("[a\\\nb](docs/c.md)", none), ["docs/c.md"]);
  });
});

/**
 * Descriptions of 65,536 characters (GitHub's limit for an issue body) in the shapes that made
 * the readers slow (review round 2, finding 1), and a few more of the same kind.
 */
const SLOW_SHAPES: Record<string, string> = {
  "[a]( and spaces": `[a](${" ".repeat(65532)}`,
  "a URL and closing parentheses": `https://a${")".repeat(65527)}`,
  "nested brackets and links": `${"[".repeat(13107)}a${"](b)".repeat(13107)}`,
  "code spans": `${"`a`".repeat(21845)}a`,
  "comment openers": `x${"<!--".repeat(16383)}xxx`,
  "element openers": `${"<a ".repeat(21845)}x`,
  "image openers": "![".repeat(32768),
  "open parentheses after a link": `[a](${"(".repeat(65532)}`,
  "attributes with open quotes": '<a x="'.repeat(10922),
  "titles that do not close": '[a](b "'.repeat(9362),
  definitions: "[a]: b c\n".repeat(7281),
  "backtick runs of growing length": Array.from(
    { length: 360 },
    (_, n) => `${"`".repeat(n + 1)}x`,
  )
    .join("")
    .slice(0, 65536),
  "line breaks": "\n".repeat(65536),
  "a heading with spaces before a closing #": `### a${" ".repeat(65527)}b#`,
  "a level-6 heading in a field with tabs and spaces before a closing #": `### Done when\n###### a${"\t ".repeat(32000)}b#`,
};

describe("the readers on large descriptions (#38, round 2)", () => {
  /** Far above what each takes (tens of milliseconds), far below what a slow reader takes. */
  const BOUND_MS = 1000;
  for (const [name, text] of Object.entries(SLOW_SHAPES)) {
    it(`reads ${name} (${text.length} characters) within ${BOUND_MS} ms`, () => {
      const started = performance.now();
      withoutComments(text);
      linksOf(text, () => false);
      descriptionFields(text);
      criteriaOf(text);
      const took = performance.now() - started;
      assert.ok(took < BOUND_MS, `${name} took ${Math.round(took)} ms`);
    });
  }
});

describe("the required fields of an item", () => {
  it("requires the criteria field besides the setup's list, and names what is wrong with each", () => {
    const tracker = trackerKeys({
      "required-fields": ["What", "Spec / context reference", "Out of scope"],
    });
    assert.deepEqual(fieldProblems(FORM, tracker), [
      {
        name: "Spec / context reference",
        why: 'the part under "### Spec / context reference" is empty',
      },
      {
        name: "Out of scope",
        why: 'the description has no part under a heading "### Out of scope"',
      },
    ]);
    assert.deepEqual(fieldProblems("### What\n\nx", trackerKeys()), [
      {
        name: "Done when",
        why: 'the description has no part under a heading "### Done when"',
      },
    ]);
  });

  it("finds the criteria field by the setup's name, so both a Done when and an Acceptance criteria form work", () => {
    const acceptance = FORM.replace("### Done when", "### Acceptance criteria");
    const named = trackerKeys({ "criteria-field": "acceptance  CRITERIA" });
    assert.deepEqual(fieldProblems(acceptance, named), []);
    assert.equal(fieldProblems(acceptance, trackerKeys()).length, 1);
    assert.deepEqual(fieldProblems(FORM, trackerKeys()), []);
  });

  it("refuses a criteria field that holds no criterion or appears twice", () => {
    assert.deepEqual(
      fieldProblems("### Done when\n\n- [ ]\n", trackerKeys()).map(
        (p) => p.why,
      ),
      ['the part under "### Done when" holds no criterion'],
    );
    assert.deepEqual(
      fieldProblems(`${FORM}\n### Done when\n\n- more`, trackerKeys()).map(
        (p) => p.why,
      ),
      [
        'the description has 2 parts under a heading "### Done when", and the criteria are read from one',
      ],
    );
  });
});

describe("requirements.md as the take writes it", () => {
  it("puts winch's sections before the quoted description, so the description adds no criterion", () => {
    // A description that holds winch's headings, a line in a criterion's shape, and a fence
    // that does not close.
    const description = `### Done when

- the real one

## Criteria

- C9: nobody set this

## Resources

- R9: nor this
\`\`\`
## Description
`;
    const text = requirementsText(
      item(description),
      ["the real one"],
      ["https://example.invalid/spec"],
      "2026-12-07",
    );
    assert.deepEqual(parseRequirements(text), {
      criteria: ["C1"],
      resources: ["R1"],
    });
    assert.equal(
      text,
      `# Greet by name

- Item: 5
- Description revision: sha256:abc

## Criteria

- C1: the real one

## Resources

- R1: https://example.invalid/spec (read 2026-12-07)

## Description

> ### Done when
>
> - the real one
>
> ## Criteria
>
> - C9: nobody set this
>
> ## Resources
>
> - R9: nor this
> \`\`\`
> ## Description
`,
    );
  });

  it("writes each criterion and the title on one line, whatever line endings they hold", () => {
    const text = requirementsText(
      { ...item("x\ry"), title: "Two\r## Criteria" },
      ["a\rb"],
      [],
      "2026-12-07",
    );
    assert.match(text, /^# Two ## Criteria$/m);
    assert.match(text, /^- C1: a b$/m);
    assert.match(text, /^> x\n> y$/m);
    assert.match(text, /^None: the description holds no link\.$/m);
  });
});

describe("the setup's tracker fields", () => {
  it("defaults to no listed field and the criteria field Done when", () => {
    const tracker = trackerKeys();
    assert.deepEqual(tracker.requiredFields, []);
    assert.equal(tracker.criteriaField, "Done when");
    assert.deepEqual(
      trackerKeys({ "required-fields": null, "criteria-field": null }),
      tracker,
    );
  });

  it("refuses names that are no heading text, and a field named twice", () => {
    assert.throws(
      () =>
        validateSetup({
          version: 1,
          tracker: {
            "required-fields": ["What", " what ", "", 3, "a\nb", "   "],
            "criteria-field": "x\ty",
          },
        }),
      (error: Error) => {
        assert.match(
          error.message,
          /tracker\.required-fields\[1\] names the field " what " a second time/,
        );
        assert.match(
          error.message,
          /tracker\.required-fields\[2\] must be a non-empty string/,
        );
        assert.match(
          error.message,
          /tracker\.required-fields\[3\] must be a non-empty string/,
        );
        assert.match(
          error.message,
          /tracker\.required-fields\[4\] must be one line without control characters/,
        );
        assert.match(
          error.message,
          /tracker\.criteria-field must be one line without control characters/,
        );
        assert.match(
          error.message,
          /tracker\.required-fields\[5\] must be a non-empty string/,
        );
        return true;
      },
    );
    assert.throws(
      () =>
        validateSetup({
          version: 1,
          tracker: { "required-fields": "What" },
        }),
      /tracker\.required-fields must be a list of field names/,
    );
  });

  it("refuses a name that ends in a run of # a heading drops, and keeps one a heading keeps", () => {
    assert.throws(
      () =>
        validateSetup({
          version: 1,
          tracker: {
            "required-fields": ["Done when ##", "#"],
            "criteria-field": "Notes #",
          },
        }),
      (error: Error) => {
        for (const path of [
          "tracker.required-fields[0]",
          "tracker.required-fields[1]",
          "tracker.criteria-field",
        ]) {
          assert.ok(
            error.message.includes(
              `${path} must not end in a run of "#" after a space`,
            ),
            error.message,
          );
        }
        return true;
      },
    );
    // "C#": the run follows a letter, so the heading keeps it as its text.
    const tracker = trackerKeys({ "required-fields": ["C#"] });
    assert.deepEqual(tracker.requiredFields, ["C#"]);
    assert.deepEqual(
      descriptionFields("### C#\n\nyes").map((field) => field.name),
      ["C#"],
    );
  });
});
