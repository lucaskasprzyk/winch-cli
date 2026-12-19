import { addCustomers } from "./customers.js";

/** Takes a list with one customer a line: name, mail and phone, with a semicolon between them. */
export function importCustomers(bytes) {
  const lines = bytes.toString("utf8").trim().split("\n");
  if (lines.length > 500) throw new Error("too many lines");
  const customers = lines.map((line) => {
    const [name = "", mail = "", phone = ""] = line.split(";");
    return { name: name.trim(), mail: mail.trim(), phone: phone.trim() };
  });
  addCustomers(customers);
  return customers.length;
}
