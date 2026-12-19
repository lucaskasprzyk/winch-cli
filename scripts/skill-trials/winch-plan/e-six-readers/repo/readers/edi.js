// Reads the order messages of the wholesalers.
const fs = require("node:fs");
const { parseLine } = require("./edi-format.js");

module.exports = function read(path, done) {
  fs.readFile(path, "utf8", (error, text) => {
    if (error) return done(error);
    const orders = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const order = parseLine(line);
      if (order === null) return done(new Error(`cannot read: ${line}`));
      orders.push(order);
    }
    done(null, orders);
  });
};
