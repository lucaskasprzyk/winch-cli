const assert = require("node:assert/strict");
const { test } = require("node:test");
const { greet, farewell } = require("./greet.js");

test("greets a person by name", () => {
  assert.equal(greet("Ann"), "Hello, Ann!");
});

test("says goodbye to a person by name", () => {
  assert.equal(farewell("Ann"), "Goodbye, Ann!");
});

test("greets a missing name as a stranger", () => {
  assert.equal(greet(), "Hello, stranger!");
  assert.equal(greet(""), "Hello, stranger!");
});

test("says goodbye to a missing name as a stranger", () => {
  assert.equal(farewell(), "Goodbye, stranger!");
  assert.equal(farewell(""), "Goodbye, stranger!");
});
