import { importCustomers } from "./import.js";

/** Answers the upload of a customer list with one sentence for the page. */
export function uploadPage(upload) {
  try {
    const count = importCustomers(upload.bytes);
    return `${count} customers imported`;
  } catch {
    return "Import failed";
  }
}
