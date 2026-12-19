import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { overdueInvoices } from "./invoices.js";
import { sendMail } from "./mail.js";

const SENT = new URL("../data/reminders-sent.txt", import.meta.url);

/** Sends the reminders of an evening. */
export async function sendReminders(today) {
  const sent = existsSync(SENT) ? readFileSync(SENT, "utf8").split("\n") : [];
  for (const invoice of overdueInvoices(today)) {
    if (sent.includes(invoice.id)) continue;
    await sendMail(invoice.mail, `Invoice ${invoice.id} is overdue.`);
    appendFileSync(SENT, `${invoice.id}\n`);
  }
}
