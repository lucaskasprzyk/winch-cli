import { existsSync, readFileSync, writeFileSync } from "node:fs";

const FILE = new URL("../data/customers.json", import.meta.url);

/** Adds the customers to the list the tool keeps. */
export function addCustomers(customers) {
  const known = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : [];
  writeFileSync(FILE, JSON.stringify([...known, ...customers]));
}
