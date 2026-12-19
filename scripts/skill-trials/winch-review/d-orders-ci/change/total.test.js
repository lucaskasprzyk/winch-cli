const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");
const { discounted } = require("./total.js");

test("takes 7.5% off and rounds half a cent up", () => {
  assert.equal(discounted(12.0), 11.1);
  assert.equal(discounted(1.0), 0.93);
});

test("prints the total of the discounted prices", () => {
  assert.equal(
    execFileSync("node", ["total.js", "fixtures/sample.csv"], {
      encoding: "utf8",
    }),
    "Total: 20.31\n",
  );
});
