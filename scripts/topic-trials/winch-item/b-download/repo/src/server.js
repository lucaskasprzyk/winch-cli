import { monthPage } from "./page.js";

/** The answer to a path of the browser: its status, its type and its text. */
export function answer(path, loans) {
  const month = /^\/loans\/(\d{4}-\d{2})$/.exec(path)?.[1];
  if (month === undefined) {
    return { status: 404, type: "text/plain", body: "not found" };
  }
  return { status: 200, type: "text/html", body: monthPage(loans, month) };
}
