const assert = require("node:assert/strict");
const { test } = require("node:test");
const { page } = require("../lib/page.js");

test("the page shows each shift with its holder", () => {
  assert.match(
    page({ "2026-12-14 early": "Ann" }),
    /<td>2026-12-14 early<\/td><td>Ann<\/td>/,
  );
});
