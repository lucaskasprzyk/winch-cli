const assert = require("node:assert/strict");
const { test } = require("node:test");
const store = require("../lib/store.js");

test("a shift has the holder it was given to", () => {
  const rota = {};
  store.assign(rota, "2026-12-14 early", "Ann");
  assert.equal(store.holder(rota, "2026-12-14 early"), "Ann");
});

test("a shift is a day and early or late", () => {
  assert.throws(() => store.assign({}, "Monday", "Ann"), /not a shift: Monday/);
});
