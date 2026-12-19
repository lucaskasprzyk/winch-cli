const COLUMNS = ["number", "day", "customer", "amount"];

/** The orders as the text of the file the office downloads, one order a line. */
export function ordersFile(orders) {
  const lines = orders.map((order) =>
    COLUMNS.map((column) => order[column]).join("\t"),
  );
  return [COLUMNS.join("\t"), ...lines].join("\n");
}
