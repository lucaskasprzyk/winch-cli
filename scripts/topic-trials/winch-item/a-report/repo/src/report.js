/** The entries of a month, in the order of their days. */
export function monthlyHours(entries, year, month) {
  const start = `${year}-${String(month).padStart(2, "0")}-`;
  return entries
    .filter(({ day }) => day.startsWith(start))
    .sort((a, b) => a.day.localeCompare(b.day));
}
