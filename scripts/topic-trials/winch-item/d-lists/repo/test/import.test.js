import assert from "node:assert/strict";
import { test } from "node:test";
import { Customers } from "../src/customers.js";
import { importList } from "../src/import.js";
import { yearlyLetters } from "../src/letter.js";

test("adds each line of a list", () => {
  const customers = new Customers();
  const said = importList(
    "Customer A;a@example.invalid;;\nCustomer B;;555-0101;Yard 2\n",
    customers,
  );
  assert.equal(said, "2 customers added");
  assert.equal(customers.all()[1].phone, "555-0101");
});

test("writes a letter to a customer", () => {
  const customers = new Customers();
  importList("Customer A;;;Yard 1", customers);
  assert.equal(
    yearlyLetters(customers, "Thank you.")[0].text,
    "Dear Customer A,\n\nThank you.",
  );
});
