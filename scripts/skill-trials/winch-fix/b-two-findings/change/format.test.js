const assert = require("node:assert/strict");
const { test } = require("node:test");
const { formatPrice } = require("./price.js");
const { formatPercent } = require("./percent.js");

test("formats an amount in cents as dollars", () => {
  assert.equal(formatPrice(1234), "$12.34");
  assert.equal(formatPrice(5), "$0.05");
});

test("formats a ratio as a whole percent", () => {
  assert.equal(formatPercent(0.5), "50%");
});
