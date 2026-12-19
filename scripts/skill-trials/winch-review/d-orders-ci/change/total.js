const { readFileSync } = require("node:fs");

const DISCOUNT = 0.075;

/** The price of one order after the discount, rounded to the cent. */
function discounted(price) {
  return Number((price * (1 - DISCOUNT)).toFixed(2));
}

/** The sum of the discounted prices of every order in the CSV text. */
function total(csv) {
  const rows = csv.trim().split("\n").slice(1);
  let sum = 0;
  for (const row of rows) {
    const price = Number(row.split(",")[2]);
    sum += discounted(price);
  }
  return sum.toFixed(2);
}

if (require.main === module) {
  const file = process.argv[2] ?? "orders.csv";
  console.log(`Total: ${total(readFileSync(file, "utf8"))}`);
}

module.exports = { discounted, total };
