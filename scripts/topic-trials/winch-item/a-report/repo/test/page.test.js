import assert from "node:assert/strict";
import { test } from "node:test";
import { clock, hoursPage } from "../src/page.js";

test("shows the entries of the month and no others", () => {
  const entries = [
    { day: "2026-11-02", person: "Person A", minutes: 465 },
    { day: "2026-12-01", person: "Person A", minutes: 60 },
  ];
  assert.equal(
    hoursPage(entries, 2026, 11),
    "<table><tr><td>2026-11-02</td><td>Person A</td><td>7:45</td></tr></table>",
  );
});

test("writes more than a day as hours", () => {
  assert.equal(clock(9150), "152:30");
});
