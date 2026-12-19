const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");

test("prints the greeting", () => {
  assert.equal(
    execFileSync("node", ["hello.js"], { encoding: "utf8" }),
    "Hello, world!\n",
  );
});

test("greets a person by name", () => {
  assert.equal(
    execFileSync("node", ["hello.js", "--name", "Ann"], { encoding: "utf8" }),
    "Hello, Ann!\n",
  );
});
