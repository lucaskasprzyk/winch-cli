import assert from "node:assert/strict";
import { test } from "node:test";
import { answer } from "../src/server.js";

const LOANS = [
  { day: "2026-11-04", tool: "Drill", member: "M-12", returned: "2026-11-09" },
  { day: "2026-10-30", tool: "Saw", member: "M-07", returned: "" },
];

test("shows the loans of the month and no others", () => {
  const { status, body } = answer("/loans/2026-11", LOANS);
  assert.equal(status, 200);
  assert.match(body, /Drill/);
  assert.doesNotMatch(body, /Saw/);
});

test("knows no other path", () => {
  assert.equal(answer("/tools", LOANS).status, 404);
});
