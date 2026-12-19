/** The name under which the browser saves the file. */
export const FILE_NAME = "orders.csv";

const COLUMNS = ["number", "day", "customer", "amount"];

/** The orders as the text of the file, one order a line below the names of the columns. */
export function ordersFile(orders) {
  const lines = orders.map((order) =>
    COLUMNS.map((column) => order[column]).join("|"),
  );
  return `${[COLUMNS.join("|"), ...lines].join("\n")}\n`;
}
