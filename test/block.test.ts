import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readBlock, stampBlock, withoutBlock } from "../src/block.ts";

// winch's block at the start of a step's file (#40): docs/architecture.md, "winch's block in a
// step's file".

const FIELDS = [
  ["plan-sha256", "a".repeat(64)],
  ["round", "2"],
  ["profile", '"default"'],
] as const;
const BLOCK = `---\nplan-sha256: ${"a".repeat(64)}\nround: 2\nprofile: "default"\n---\n`;

describe("winch's block", () => {
  it("puts the block at the start and keeps every byte of the agent's text, line endings included", () => {
    for (const text of [
      "# Review\r\n\r\nVerdict: approve\r\n",
      "no line ending at the end",
      "",
      "\n\n  leading blank lines\n",
      "---\nno closing line, so no block\n",
    ]) {
      const stamped = stampBlock(text, FIELDS);
      assert.equal(stamped, `${BLOCK}${text}`, JSON.stringify(text));
      assert.equal(withoutBlock(stamped), text);
    }
  });

  it("writes its block over every block the agent put at the start, and nowhere else", () => {
    const agent =
      "---\nplan-sha256: 0000\nround: 9\n---\r\n---\nverdict: approve\n---\n# Review\n---\nlater: kept\n---\n";
    assert.equal(
      stampBlock(agent, FIELDS),
      `${BLOCK}# Review\n---\nlater: kept\n---\n`,
    );
  });

  it("does not change a stamped file stamped again", () => {
    for (const text of ["# R\n", "---\nx: 1\n---\n# R", "---\nopen\n"]) {
      const once = stampBlock(text, FIELDS);
      assert.equal(stampBlock(once, FIELDS), once);
    }
  });

  it("reads the fields of the block at the start only, and a key given twice as no value", () => {
    assert.deepEqual(Object.fromEntries(readBlock(`${BLOCK}# R\n`) ?? []), {
      "plan-sha256": "a".repeat(64),
      round: "2",
      profile: '"default"',
    });
    assert.equal(readBlock("# R\n---\nround: 1\n---\n"), null);
    assert.equal(readBlock("---\nround: 1\n"), null);
    assert.equal(
      readBlock("---\nround: 1\nround: 2\n---\n")?.get("round"),
      null,
    );
  });
});
