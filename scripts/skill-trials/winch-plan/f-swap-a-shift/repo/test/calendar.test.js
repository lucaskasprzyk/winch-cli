const assert = require("node:assert/strict");
const { test } = require("node:test");
const { calendar } = require("../lib/calendar.js");

test("the calendar has an entry for each shift", () => {
  const text = calendar({ "2026-12-14 late": "Ann" });
  assert.match(text, /DTSTART:20261214T130000\r\nDTEND:20261214T180000/);
  assert.match(text, /SUMMARY:Ann/);
});
