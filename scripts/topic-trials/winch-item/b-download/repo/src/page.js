import { COLUMNS, loansOf } from "./loans.js";

/** The loans of a month as an HTML page. */
export function monthPage(loans, month) {
  const row = (tag, cells) =>
    `<tr>${cells.map((cell) => `<${tag}>${cell}</${tag}>`).join("")}</tr>`;
  const rows = loansOf(loans, month).map((loan) =>
    row(
      "td",
      COLUMNS.map((column) => loan[column]),
    ),
  );
  return `<h1>Loans ${month}</h1><table>${row("th", COLUMNS)}${rows.join("")}</table>`;
}
