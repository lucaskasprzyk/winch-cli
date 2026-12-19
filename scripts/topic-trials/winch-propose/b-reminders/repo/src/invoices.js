import { readFileSync } from "node:fs";

const FILE = new URL("../data/invoices.json", import.meta.url);

/** The invoices that are not paid and were due before the day. */
export function overdueInvoices(today) {
  return JSON.parse(readFileSync(FILE, "utf8")).filter(
    (invoice) => !invoice.paid && invoice.due < today,
  );
}
