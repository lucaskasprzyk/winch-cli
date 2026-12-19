import { allBookings } from "./bookings.js";

/** The first and the last day of a month, as the bookings write their days. */
export function monthDays(year, month) {
  const start = `${year}-${String(month).padStart(2, "0")}`;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { first: `${start}-01`, last: `${start}-${days}` };
}

/** The bookings of a month, in the order of their days, and their sum. */
export function monthlyReport(year, month) {
  const { first, last } = monthDays(year, month);
  const rows = allBookings()
    .filter(({ day }) => day >= first && day < last)
    .sort((a, b) => a.day.localeCompare(b.day));
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  return { rows, total };
}
