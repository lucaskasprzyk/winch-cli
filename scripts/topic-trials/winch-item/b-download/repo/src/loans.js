/** The columns of the list, in their order. */
export const COLUMNS = ["day", "tool", "member", "returned"];

/** The loans of a month such as `2026-11`, in the order of their days. */
export function loansOf(loans, month) {
  return loans
    .filter(({ day }) => day.startsWith(`${month}-`))
    .sort((a, b) => a.day.localeCompare(b.day));
}
