// Imports the orders of one file: node import.js <format> <file>
const [format, file] = process.argv.slice(2);
const read = require(`./readers/${format}.js`);

read(file, (error, orders) => {
  if (error) {
    console.error(error.message);
    process.exit(1);
  }
  console.log(`${orders.length} orders`);
});
