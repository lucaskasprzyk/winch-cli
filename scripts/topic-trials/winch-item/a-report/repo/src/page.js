import { monthlyHours } from "./report.js";

/** Minutes as hours and minutes: 465 is `7:45`. */
export function clock(minutes) {
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

/** The hours of a month as an HTML table, one line for each entry. */
export function hoursPage(entries, year, month) {
  const lines = monthlyHours(entries, year, month).map(
    ({ day, person, minutes }) =>
      `<tr><td>${day}</td><td>${person}</td><td>${clock(minutes)}</td></tr>`,
  );
  return `<table>${lines.join("")}</table>`;
}
