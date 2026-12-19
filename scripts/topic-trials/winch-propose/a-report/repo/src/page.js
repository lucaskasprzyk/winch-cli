import { monthlyReport } from "./report.js";

function money(cents) {
  return (cents / 100).toFixed(2);
}

/** The report of a month as an HTML table. */
export function reportPage(year, month) {
  const { rows, total } = monthlyReport(year, month);
  const lines = rows.map(
    ({ day, text, amount }) =>
      `<tr><td>${day}</td><td>${text}</td><td>${money(amount)}</td></tr>`,
  );
  return `<table>${lines.join("")}<tr><td>Total</td><td></td><td>${money(total)}</td></tr></table>`;
}
