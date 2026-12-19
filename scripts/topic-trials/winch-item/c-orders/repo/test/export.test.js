import assert from "node:assert/strict";
import { test } from "node:test";
import { ordersFile } from "../src/export.js";

test("writes one order a line below the names of the columns", () => {
  const order = {
    number: 41,
    day: "2026-11-03",
    customer: "Customer A",
    amount: "12.50",
  };
  const lines = ordersFile([order]).split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^number.*amount$/);
  assert.match(lines[1], /^41.*12\.50$/);
});
